'use strict';
// db/pool.js (hardening REL-03 / DB-02): pool limits, MySQL max_execution_time on every new
// connection, the single retry for read queries, and how mysql2 fails against a database
// that does not answer. Uses real mysql2 pools; none of them reaches a MySQL server.
const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const mysql = require('mysql2/promise');
const { load } = require('./helpers/stub');
const { isTransientDbError } = require('../lib/errors');

// db/pool.js builds its pool when it loads, so it needs connection settings (never used here).
if (!process.env.DATABASE_URL) {
  process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
  process.env.DB_USER = process.env.DB_USER || 'prueba';
  process.env.DB_NAME = process.env.DB_NAME || 'prueba';
}
const pool = load('db/pool.js');
after(() => pool.end());

const BASE = { DB_HOST: 'db', DB_USER: 'u', DB_NAME: 'n' };

function quietLog() {
  const lines = [];
  const push = (...args) => lines.push(args.join(' '));
  return { lines, log: push, warn: push, error: push };
}

describe('buildConfig / dbLimits', () => {
  test('límites por defecto', () => {
    const c = pool.buildConfig(BASE);
    assert.equal(c.host, 'db');
    assert.equal(c.connectionLimit, 10);
    assert.equal(c.maxIdle, 10);
    assert.equal(c.queueLimit, 50);
    assert.equal(c.connectTimeout, 10000);
    assert.equal(c.idleTimeout, 60000);
    assert.equal(c.enableKeepAlive, true);
    assert.equal(c.waitForConnections, true);
    assert.equal(c.multipleStatements, false);
    assert.equal(pool.dbLimits({}).queryTimeoutMs, 15000);
  });

  test('se ajustan con variables de entorno; los valores no válidos usan el valor por defecto', () => {
    const c = pool.buildConfig({ ...BASE, DB_CONNECTION_LIMIT: '20', DB_QUEUE_LIMIT: '5', DB_CONNECT_TIMEOUT_MS: 'abc', DB_IDLE_TIMEOUT_MS: '-1' });
    assert.deepEqual([c.connectionLimit, c.maxIdle, c.queueLimit, c.connectTimeout, c.idleTimeout], [20, 20, 5, 10000, 60000]);
    assert.equal(pool.dbLimits({ DB_QUERY_TIMEOUT_MS: '30000' }).queryTimeoutMs, 30000);
    assert.equal(pool.dbLimits({ DB_QUERY_TIMEOUT_MS: '0' }).queryTimeoutMs, 15000);
    assert.equal(pool.dbLimits({ DB_QUERY_TIMEOUT_MS: '1.5' }).queryTimeoutMs, 15000);
  });

  test('con DATABASE_URL lleva los mismos límites', () => {
    const c = pool.buildConfig({ DATABASE_URL: 'mysql://u:p@db:3306/n' });
    assert.equal(c.uri, 'mysql://u:p@db:3306/n');
    assert.equal(c.queueLimit, 50);
    assert.equal(c.host, undefined);
  });

  test('sin datos de conexión falla con un mensaje claro', () => {
    assert.throws(() => pool.buildConfig({}), /Database settings missing.*missing: DB_HOST, DB_USER, DB_NAME/);
  });
});

describe('pool del servicio', () => {
  test('mysql2 recibe los límites y cada conexión nueva pasa por sessionSetup', () => {
    const limits = pool.dbLimits();
    const core = pool.pool; // mysql2 Pool behind the promise wrapper
    assert.equal(core.config.queueLimit, limits.queueLimit);
    assert.equal(core.config.connectionLimit, limits.connectionLimit);
    assert.equal(core.config.connectionConfig.connectTimeout, limits.connectTimeout);
    assert.equal(core.config.connectionConfig.enableKeepAlive, true);
    assert.equal(pool.listenerCount('connection'), 1);
  });
});

describe('sessionSetup: max_execution_time por conexión', () => {
  const limits = { connectionLimit: 10, queueLimit: 50, connectTimeout: 10000, queryTimeoutMs: 15000 };
  const fakeConn = (err = null) => {
    const conn = { sql: [], query(sql, cb) { conn.sql.push(sql); cb(err); } };
    return conn;
  };

  test('fija el tope en cada conexión y lo anuncia en el log una sola vez', () => {
    const log = quietLog();
    const onConnection = pool.sessionSetup(limits, log);
    const a = fakeConn();
    const b = fakeConn();
    onConnection(a);
    onConnection(b);
    assert.deepEqual(a.sql, ['SET SESSION max_execution_time = 15000']);
    assert.deepEqual(b.sql, ['SET SESSION max_execution_time = 15000']);
    assert.equal(log.lines.length, 1);
    assert.match(log.lines[0], /cola de 50, conexión 10000 ms, SELECT 15000 ms/);
  });

  test('si MySQL rechaza la variable, avisa una vez y no lanza', () => {
    const log = quietLog();
    const onConnection = pool.sessionSetup(limits, log);
    const err = Object.assign(new Error('Unknown system variable'), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE' });
    onConnection(fakeConn(err));
    onConnection(fakeConn(err));
    assert.equal(log.lines.length, 1);
    assert.match(log.lines[0], /no se pudo fijar max_execution_time \(ER_UNKNOWN_SYSTEM_VARIABLE\)/);
  });
});

describe('retryOnce', () => {
  const failing = (codes, value = 'ok') => {
    const fn = async () => {
      fn.calls += 1;
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
      return value;
    };
    fn.calls = 0;
    return fn;
  };

  test('sin error, una sola llamada', async () => {
    const fn = failing([]);
    assert.equal(await pool.retryOnce(fn, 1), 'ok');
    assert.equal(fn.calls, 1);
  });

  test('conexión perdida → reintenta una vez', async () => {
    const fn = failing(['PROTOCOL_CONNECTION_LOST']);
    assert.equal(await pool.retryOnce(fn, 1), 'ok');
    assert.equal(fn.calls, 2);
  });

  test('un timeout no se reintenta', async () => {
    const fn = failing(['ER_QUERY_TIMEOUT']);
    await assert.rejects(pool.retryOnce(fn, 1), (e) => e.code === 'ER_QUERY_TIMEOUT');
    assert.equal(fn.calls, 1);
  });

  test('si el reintento también falla, propaga ese error', async () => {
    const fn = failing(['ECONNRESET', 'ECONNRESET']);
    await assert.rejects(pool.retryOnce(fn, 1), (e) => e.code === 'ECONNRESET');
    assert.equal(fn.calls, 2);
  });
});

describe('base de datos que no responde (mysql2 real)', () => {
  test('acepta la conexión TCP y no contesta: timeout de conexión y cola llena, ambos pasajeros (503)', async () => {
    const sockets = [];
    const silent = net.createServer((s) => sockets.push(s)); // never sends the MySQL handshake
    await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const slow = mysql.createPool(pool.buildConfig({
      DB_HOST: '127.0.0.1', DB_PORT: String(silent.address().port), DB_USER: 'u', DB_NAME: 'n',
      DB_CONNECTION_LIMIT: '1', DB_QUEUE_LIMIT: '1', DB_CONNECT_TIMEOUT_MS: '300',
    }));
    try {
      const t0 = Date.now();
      const first = slow.query('SELECT 1');   // takes the only connection (handshake never comes)
      const second = slow.query('SELECT 1');  // waits in the queue (limit 1)
      const third = slow.query('SELECT 1');   // queue full: fails at once
      await assert.rejects(third, (e) => e.message === 'Queue limit reached.' && isTransientDbError(e));
      await assert.rejects(first, (e) => e.code === 'ETIMEDOUT' && isTransientDbError(e));
      assert.ok(Date.now() - t0 < 3000, 'no espera indefinidamente');
      await assert.rejects(second, (e) => isTransientDbError(e));
    } finally {
      await slow.end().catch(() => {});
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  test('puerto cerrado: conexión rechazada, también pasajera', async () => {
    const closed = net.createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));
    const down = mysql.createPool(pool.buildConfig({ DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'u', DB_NAME: 'n' }));
    try {
      await assert.rejects(down.query('SELECT 1'), (e) => e.code === 'ECONNREFUSED' && isTransientDbError(e));
    } finally {
      await down.end().catch(() => {});
    }
  });
});
