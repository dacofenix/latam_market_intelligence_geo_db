'use strict';
// lib/errors.js: only client errors (4xx) reach the browser with their message; anything
// else is answered with a generic text and an error_id, and the details stay in the log.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  httpError, isClientError, isTransientDbError, jsonHandler, errorHandler, GENERIC_MESSAGE, BUSY_MESSAGE,
} = require('../lib/errors');

const req = { method: 'GET', originalUrl: '/v1/prueba' };
function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    headersSent: false,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.headersSent = true; return this; },
  };
}

describe('httpError / isClientError', () => {
  test('un 4xx lleva status y se puede mostrar', () => {
    const e = httpError(404, 'No existe');
    assert.equal(e.status, 404);
    assert.equal(e.message, 'No existe');
    assert.equal(e.expose, true);
    assert.equal(isClientError(e), true);
  });

  test('un 5xx o un error sin status no es del cliente', () => {
    assert.equal(httpError(503, 'x').expose, false);
    assert.equal(isClientError(httpError(503, 'x')), false);
    assert.equal(isClientError(new Error('x')), false);
    assert.equal(isClientError(null), false);
  });
});

describe('jsonHandler', () => {
  test('responde con el valor devuelto', async () => {
    const res = fakeRes();
    await jsonHandler('t')(async () => ({ ok: 1 }))(req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: 1 });
  });

  test('un 4xx conserva su mensaje', async () => {
    const res = fakeRes();
    await jsonHandler('t')(async () => { throw httpError(400, 'Nivel no válido'); })(req, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: 'Nivel no válido' });
  });

  test('un error interno no muestra el detalle y lo deja en el log con un error_id', async (t) => {
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    const res = fakeRes();
    await jsonHandler('t')(async () => {
      throw new Error("Access denied for user 'geo'@'10.0.0.5'");
    })(req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, GENERIC_MESSAGE);
    assert.match(res.body.error_id, /^[0-9a-f-]{36}$/);
    assert.doesNotMatch(JSON.stringify(res.body), /Access denied|10\.0\.0\.5/);
    assert.ok(logged.some((l) => l.includes(res.body.error_id) && l.includes('Access denied')));
  });
});

describe('fallas pasajeras de la base de datos → 503', () => {
  const dbError = (props) => Object.assign(new Error(props.message || 'db'), props);

  test('cola llena, SELECT cortado, timeout, conexión rechazada o perdida', () => {
    for (const e of [
      dbError({ message: 'Queue limit reached.' }),
      dbError({ code: 'ER_QUERY_TIMEOUT', errno: 3024 }),
      dbError({ code: 'ETIMEDOUT' }),
      dbError({ code: 'ECONNREFUSED' }),
      dbError({ code: 'PROTOCOL_CONNECTION_LOST' }),
      dbError({ code: 'ER_CON_COUNT_ERROR' }),
    ]) assert.equal(isTransientDbError(e), true, e.code || e.message);
    for (const e of [dbError({ code: 'ER_NO_SUCH_TABLE' }), dbError({ code: 'ER_PARSE_ERROR' }), new Error('x'), null]) {
      assert.equal(isTransientDbError(e), false);
    }
  });

  test('responde 503 con Retry-After y error_id, sin el detalle del driver', async (t) => {
    t.mock.method(console, 'error', () => {});
    const res = fakeRes();
    await jsonHandler('t')(async () => {
      throw dbError({ code: 'ER_QUERY_TIMEOUT', errno: 3024, message: 'Query execution was interrupted, maximum statement execution time exceeded' });
    })(req, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '5');
    assert.equal(res.body.error, BUSY_MESSAGE);
    assert.ok(res.body.error_id);
    assert.doesNotMatch(JSON.stringify(res.body), /maximum statement/);
  });
});

describe('errorHandler', () => {
  const never = () => assert.fail('no debe pasar el error a next()');

  test('JSON mal formado → 400 con un mensaje claro', () => {
    const res = fakeRes();
    const err = Object.assign(new SyntaxError('Unexpected end of JSON input'),
      { status: 400, type: 'entity.parse.failed', expose: true });
    errorHandler(err, req, res, never);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: 'El cuerpo de la petición no es JSON válido' });
  });

  test('cuerpo demasiado grande → 413', () => {
    const res = fakeRes();
    errorHandler(Object.assign(new Error('too large'), { status: 413, type: 'entity.too.large', expose: true }), req, res, never);
    assert.equal(res.statusCode, 413);
    assert.deepEqual(res.body, { error: 'El cuerpo de la petición es demasiado grande' });
  });

  test('un 4xx que no se puede mostrar usa un texto genérico', () => {
    const res = fakeRes();
    errorHandler(Object.assign(new Error('ENOENT /srv/app/public/x'), { statusCode: 404, expose: false }), req, res, never);
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.body, { error: 'Solicitud no válida' });
  });

  test('cualquier otro error → 500 genérico', (t) => {
    t.mock.method(console, 'error', () => {});
    const res = fakeRes();
    errorHandler(new Error('ER_NO_SUCH_TABLE: geo.load_batch'), req, res, never);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, GENERIC_MESSAGE);
    assert.doesNotMatch(JSON.stringify(res.body), /ER_NO_SUCH_TABLE/);
  });

  test('si la respuesta ya empezó, pasa el error a next()', () => {
    const res = fakeRes();
    res.headersSent = true;
    const err = new Error('tarde');
    let passed = null;
    errorHandler(err, req, res, (e) => { passed = e; });
    assert.equal(passed, err);
  });
});
