'use strict';
// lib/shutdown.js (hardening REL-02): ordered shutdown with a real HTTP server and a fake pool.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { load, fakePool, sleep } = require('./helpers/stub');
const { gracefulShutdown, failStaleBatches, STALE_NOTE } = require('../lib/shutdown');

function quietLog() {
  const lines = [];
  const push = (...args) => lines.push(args.join(' '));
  return { lines, log: push, warn: push, error: push };
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      server.testPort = server.address().port; // address() is null once the server closes
      resolve(server);
    });
  });
}

function get(server, path, agent = false) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.testPort, path, agent }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body, at: Date.now() }));
    });
    req.on('error', reject);
  });
}

function trackPool() {
  return { ended: false, endedAt: 0, async end() { this.ended = true; this.endedAt = Date.now(); } };
}

test('SIGTERM con una carga en curso: la deja terminar, cierra el pool y sale con 0', async () => {
  const ops = load('lib/operations.js');
  const server = await listen((req, res) => {
    if (req.url === '/slow') {
      ops.exclusive('load', () => sleep(600)).then(() => res.end('done'),
        (e) => { res.statusCode = e.status; res.end(e.message); });
    } else res.end('fast');
  });
  const pool = trackPool();
  const log = quietLog();
  const exits = [];
  const shutdown = gracefulShutdown({ server, pool, operations: ops, timeoutMs: 3000, log, exit: (c) => exits.push(c) });

  const slow = get(server, '/slow');
  await sleep(100);
  assert.equal(ops.currentOperation(), 'load');
  const t0 = Date.now();
  const done = shutdown('SIGTERM');
  assert.equal(shutdown('SIGTERM'), done, 'una segunda señal devuelve el mismo cierre');
  await assert.rejects(get(server, '/fast'), /ECONNREFUSED/, 'ya no acepta conexiones nuevas');
  await assert.rejects(ops.exclusive('validate', async () => 1), (e) => e.status === 503, 'no arranca operaciones nuevas');

  const r = await slow;
  assert.deepEqual([r.status, r.body], [200, 'done'], 'la petición en curso termina bien');
  await done;
  assert.deepEqual(exits, [0]);
  assert.ok(pool.ended && pool.endedAt >= r.at, 'el pool se cierra después de la operación');
  assert.ok(Date.now() - t0 >= 400, 'esperó a la operación');
  assert.ok(log.lines.some((l) => /esperando a que termine «load»/.test(l)));
});

test('una conexión keep-alive (como la del proxy) no retrasa el cierre', async () => {
  const ops = load('lib/operations.js');
  const server = await listen((req, res) => { ops.exclusive('validate', () => sleep(300)).then(() => res.end('ok')); });
  server.keepAliveTimeout = 5000;
  const pool = trackPool();
  const exits = [];
  const agent = new http.Agent({ keepAlive: true });
  const pending = get(server, '/v', agent);
  await sleep(50);
  const t0 = Date.now();
  await gracefulShutdown({ server, pool, operations: ops, timeoutMs: 8000, log: quietLog(), exit: (c) => exits.push(c) })('SIGTERM');
  const r = await pending;
  agent.destroy();
  assert.deepEqual(exits, [0]);
  assert.ok(Date.now() - t0 < 1500, `cerró sin esperar el keep-alive (${Date.now() - t0} ms)`);
  assert.ok(pool.endedAt >= r.at);
});

test('una operación que no es una petición (RELOAD_ON_BOOT) también se espera', async () => {
  const ops = load('lib/operations.js');
  const server = await listen((req, res) => res.end('x'));
  const pool = trackPool();
  const exits = [];
  let finished = false;
  const boot = ops.exclusive('reload-on-boot', async () => { await sleep(400); finished = true; });
  await sleep(50);
  await gracefulShutdown({ server, pool, operations: ops, timeoutMs: 3000, log: quietLog(), exit: (c) => exits.push(c) })('SIGINT');
  await boot;
  assert.equal(finished, true);
  assert.deepEqual(exits, [0]);
  assert.equal(pool.ended, true);
});

test('tiempo agotado: sale con 1 y no cierra el pool a mitad de la carga', async () => {
  const ops = load('lib/operations.js');
  const server = await listen((req, res) => res.end('x'));
  const pool = trackPool();
  const log = quietLog();
  const exits = [];
  let release;
  const long = ops.exclusive('load', () => new Promise((resolve) => { release = resolve; }));
  gracefulShutdown({ server, pool, operations: ops, timeoutMs: 300, log, exit: (c) => exits.push(c) })('SIGTERM');
  await sleep(450);
  assert.deepEqual(exits, [1]);
  assert.equal(pool.ended, false);
  assert.ok(log.lines.some((l) => /tiempo agotado \(300 ms\) con «load» en curso/.test(l)));
  // In production process.exit(1) ends here; let the wait loop finish so the test exits.
  release();
  await long;
  await sleep(250);
});

test('sin nada en curso cierra enseguida', async () => {
  const ops = load('lib/operations.js');
  const server = await listen((req, res) => res.end('x'));
  const pool = trackPool();
  const exits = [];
  const t0 = Date.now();
  await gracefulShutdown({ server, pool, operations: ops, timeoutMs: 3000, log: quietLog(), exit: (c) => exits.push(c) })('SIGTERM');
  assert.deepEqual(exits, [0]);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(pool.ended, true);
});

test("failStaleBatches: marca como 'failed' los lotes que quedaron en 'running'", async () => {
  const pool = fakePool([[/^UPDATE load_batch/, { affectedRows: 2 }]]);
  const log = quietLog();
  assert.equal(await failStaleBatches(pool, log), 2);
  const { sql, params } = pool.calls[0];
  assert.match(sql, /SET status = 'failed'/);
  assert.match(sql, /WHERE status = 'running'/);
  assert.match(sql, /CONCAT_WS\(' \| ', NULLIF\(notes, ''\), \?\)/, 'conserva la nota anterior');
  assert.deepEqual(params, [STALE_NOTE]);
  assert.ok(log.lines.some((l) => /2 load_batch en 'running'/.test(l)));
});

test('failStaleBatches: sin lotes colgados no escribe nada en el log', async () => {
  const log = quietLog();
  assert.equal(await failStaleBatches(fakePool([[/^UPDATE load_batch/, { affectedRows: 0 }]]), log), 0);
  assert.equal(log.lines.length, 0);
});
