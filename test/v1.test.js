'use strict';
// routes/v1.js over HTTP (real Express router, error handler, rate limiter and operations
// lock). Database work is replaced: pool, acceptance, validation, tables and loader.
process.env.ADMIN_RATE_LIMIT_PER_15MIN = '1000';

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { stubModule, fakePool, sleep } = require('./helpers/stub');

const calls = { validate: [], load: 0, invalidate: 0, listTables: [] };
let validateImpl;
const pool = stubModule('db/pool.js', fakePool());
stubModule('lib/acceptance.js', { computeAcceptance: async () => { throw new Error('no se usa en estas pruebas'); } });
stubModule('lib/validation.js', { validateBatch: (id) => { calls.validate.push(id); return validateImpl(id); } });
stubModule('lib/tables.js', {
  listTables: async (opts) => { calls.listTables.push(opts); return { tables: [], totals: {} }; },
  tableRows: async (table, page, q, opts) => ({ table, page, q, admin: opts.admin }),
  invalidateCache: () => { calls.invalidate += 1; },
});
stubModule('lib/loader.js', {
  loadAll: async ({ log }) => {
    calls.load += 1;
    log('27 tablas cargadas');
    return { batchId: 10, rowsLoaded: 123, report: [], validation: { status: 'validated', errors: 0, infos: 2, passed: 37, total: 37 } };
  },
});
const { errorHandler } = require('../lib/errors');
const router = require('../routes/v1');

const TOKEN = 'token-de-prueba-0123456789abcdef';
const SAVED_TOKEN = process.env.ADMIN_API_TOKEN;
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use(errorHandler);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (SAVED_TOKEN === undefined) delete process.env.ADMIN_API_TOKEN;
  else process.env.ADMIN_API_TOKEN = SAVED_TOKEN;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  process.env.ADMIN_API_TOKEN = TOKEN;
  validateImpl = async (id) => ({ batchId: id || 9, status: 'validated', errors: 0, infos: 2, passed: 37, total: 37, axis: { ok: true }, accepted: true });
  calls.validate.length = 0;
  calls.listTables.length = 0;
  calls.invalidate = 0;
  calls.load = 0;
  pool.calls.length = 0;
  pool.routes = [];
});

async function post(path, { token, body = '{}' } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== undefined) headers['x-admin-token'] = token;
  const res = await fetch(base + path, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json() };
}
async function get(path, token) {
  const res = await fetch(base + path, { headers: token === undefined ? {} : { 'x-admin-token': token } });
  return { status: res.status, body: await res.json() };
}

describe('POST /v1/validate y /v1/load: acceso', () => {
  test('sin ADMIN_API_TOKEN en el servicio → 403 y no se ejecuta nada', async () => {
    delete process.env.ADMIN_API_TOKEN;
    for (const path of ['/v1/validate', '/v1/load']) {
      const r = await post(path, { token: 'cualquiera' });
      assert.equal(r.status, 403, path);
      assert.deepEqual(r.body, { error: 'Operación deshabilitada en este entorno' });
    }
    assert.equal(calls.validate.length + calls.load, 0);
  });

  test('token ausente o incorrecto → 401', async () => {
    for (const token of [undefined, '', 'x'.repeat(TOKEN.length), `${TOKEN}x`]) {
      const r = await post('/v1/validate', { token });
      assert.equal(r.status, 401, JSON.stringify(token));
      assert.deepEqual(r.body, { error: 'No autorizado' });
    }
    assert.equal(calls.validate.length, 0);
  });
});

describe('POST /v1/validate', () => {
  test('con el token: valida el lote pedido y limpia la caché de tablas', async () => {
    const r = await post('/v1/validate', { token: TOKEN, body: '{"batch_id": 7}' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { batch_id: 7, status: 'validated', errors: 0, infos: 2, passed: 37, total: 37, axis_ok: true, all_green: true });
    assert.deepEqual(calls.validate, [7]);
    assert.equal(calls.invalidate, 1);
  });

  test('dos operaciones a la vez → la segunda recibe 409', async () => {
    let release;
    validateImpl = (id) => new Promise((resolve) => {
      release = () => resolve({ batchId: id || 9, status: 'validated', errors: 0, infos: 0, passed: 1, total: 1, axis: { ok: true }, accepted: true });
    });
    const first = post('/v1/validate', { token: TOKEN });
    while (calls.validate.length === 0) await sleep(5);
    const second = await post('/v1/validate', { token: TOKEN });
    assert.deepEqual(second, { status: 409, body: { error: 'Operación en curso: validate' } });
    const load = await post('/v1/load', { token: TOKEN });
    assert.deepEqual(load, { status: 409, body: { error: 'Operación en curso: validate' } });
    assert.equal(calls.load, 0);
    release();
    assert.equal((await first).status, 200);
  });

  test('error interno → 500 genérico sin detalles de MySQL; el candado se libera', async (t) => {
    t.mock.method(console, 'error', () => {});
    validateImpl = async () => { throw new Error("ER_ACCESS_DENIED_ERROR: Access denied for user 'geo'@'10.1.2.3'"); };
    const r = await post('/v1/validate', { token: TOKEN });
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'Error interno del servidor');
    assert.ok(r.body.error_id);
    assert.doesNotMatch(JSON.stringify(r.body), /Access denied|10\.1\.2\.3/);
    assert.equal(calls.invalidate, 1);
    validateImpl = async () => ({ batchId: 9, status: 'validated', errors: 0, infos: 0, passed: 1, total: 1, axis: { ok: true }, accepted: true });
    assert.equal((await post('/v1/validate', { token: TOKEN })).status, 200);
  });

  test('base de datos lenta → 503 con Retry-After; el candado se libera', async (t) => {
    t.mock.method(console, 'error', () => {});
    validateImpl = async () => { throw Object.assign(new Error('maximum statement execution time exceeded'), { code: 'ER_QUERY_TIMEOUT', errno: 3024 }); };
    const res = await fetch(`${base}/v1/validate`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': TOKEN }, body: '{}' });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    assert.match((await res.json()).error, /ocupada o no responde/);
    validateImpl = async () => ({ batchId: 9, status: 'validated', errors: 0, infos: 0, passed: 1, total: 1, axis: { ok: true }, accepted: true });
    assert.equal((await post('/v1/validate', { token: TOKEN })).status, 200);
  });

  test('JSON mal formado → 400 claro, sin validar', async () => {
    const r = await post('/v1/validate', { token: TOKEN, body: '{"batch_id":' });
    assert.deepEqual(r, { status: 400, body: { error: 'El cuerpo de la petición no es JSON válido' } });
    assert.equal(calls.validate.length, 0);
  });
});

describe('POST /v1/load', () => {
  test('con el token: recarga, devuelve la validación y el log', async () => {
    const r = await post('/v1/load', { token: TOKEN });
    assert.equal(r.status, 200);
    assert.equal(r.body.batch_id, 10);
    assert.equal(r.body.rows_loaded, 123);
    assert.deepEqual(r.body.validation, { status: 'validated', errors: 0, infos: 2, passed: 37, total: 37 });
    assert.deepEqual(r.body.log, ['27 tablas cargadas']);
    assert.equal(calls.invalidate, 1);
  });
});

describe('GET /v1/tables', () => {
  test('solo el token correcto muestra todas las tablas', async () => {
    await get('/v1/tables');
    await get('/v1/tables', 'incorrecto');
    await get('/v1/tables', TOKEN);
    delete process.env.ADMIN_API_TOKEN;
    await get('/v1/tables', '');
    assert.deepEqual(calls.listTables, [{ admin: false }, { admin: false }, { admin: true }, { admin: false }]);
  });

  test('/v1/tables/:table/rows pasa tabla, página, búsqueda y permiso', async () => {
    const r = await get('/v1/tables/geo_zone/rows?page=2&q=BOG');
    assert.deepEqual(r.body, { table: 'geo_zone', page: '2', q: 'BOG', admin: false });
  });
});

describe('GET /v1/issues y /v1/batches/latest', () => {
  test("severity distinta de 'error' o 'info' → 400 sin consultar la base", async () => {
    const r = await get('/v1/issues?severity=x');
    assert.deepEqual(r, { status: 400, body: { error: "severity debe ser 'error' o 'info'" } });
    assert.equal(pool.calls.length, 0);
  });

  test('sin lotes → 404', async () => {
    pool.routes = [[/FROM load_batch ORDER BY id DESC LIMIT 1/, []]];
    assert.deepEqual(await get('/v1/batches/latest'), { status: 404, body: { error: 'No hay ningún load_batch' } });
  });

  test('último lote con sus conteos y el lote anterior', async () => {
    pool.routes = [
      [/FROM load_batch ORDER BY id DESC LIMIT 1/, [{ id: 9, status: 'validated', rows_loaded: 1000 }]],
      [/FROM validation_issue WHERE batch_id = \?/, [{ errors: '0', infos: '5', last_validation: '2026-11-30 18:00:00' }]],
      [/FROM load_batch WHERE id < \?/, [{ id: 8, status: 'failed', finished_at: '2026-11-29 10:00:00' }]],
    ];
    const r = await get('/v1/batches/latest');
    assert.equal(r.status, 200);
    assert.equal(r.body.id, 9);
    assert.equal(r.body.errors, 0);
    assert.equal(r.body.infos, 5);
    assert.deepEqual(r.body.previous, { id: 8, status: 'failed', finished_at: '2026-11-29 10:00:00' });
  });
});
