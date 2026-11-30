'use strict';
// Helpers for unit tests that run without MySQL.
// db/pool.js opens a pool and throws when no DB settings exist, so a test puts a fake module
// in require.cache before it loads the code under test. `node --test` runs every test file
// in its own process, so a stub never leaks into another file.
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const resolve = (rel) => require.resolve(path.join(ROOT, rel));

// Every later require() of `rel` (from any file) returns `exportsValue`.
function stubModule(rel, exportsValue) {
  const file = resolve(rel);
  const m = new Module(file);
  m.filename = file;
  m.loaded = true;
  m.exports = exportsValue;
  require.cache[file] = m;
  return exportsValue;
}

// Loads a fresh copy of a module (its own module-level state).
function load(rel) {
  const file = resolve(rel);
  delete require.cache[file];
  return require(file);
}

// Fake mysql2/promise pool. `routes` is a list of [regex, rows | (sql, params) => rows];
// the first regex that matches the SQL answers. query() resolves to [rows] like mysql2.
// SQL that no route expects rejects, so a test never passes on a query it did not foresee.
// Every query is kept in pool.calls; connections from getConnection() log their statements.
function fakePool(routes = []) {
  const pool = {
    routes,
    calls: [],
    connections: [],
    ended: false,
    async query(sql, params = []) {
      pool.calls.push({ sql, params });
      for (const [re, out] of pool.routes) {
        if (re.test(sql)) return [typeof out === 'function' ? await out(sql, params) : out];
      }
      throw new Error(`fakePool: consulta no prevista: ${sql}`);
    },
    async getConnection() {
      const conn = {
        log: [],
        released: false,
        async beginTransaction() { conn.log.push('BEGIN'); },
        async commit() { conn.log.push('COMMIT'); },
        async rollback() { conn.log.push('ROLLBACK'); },
        release() { conn.released = true; },
        async query(sql, params = []) {
          conn.log.push(sql.trim().split(/\s+/)[0].toUpperCase());
          return pool.query(sql, params);
        },
      };
      pool.connections.push(conn);
      return conn;
    },
    async end() { pool.ended = true; },
  };
  return pool;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { ROOT, stubModule, load, fakePool, sleep };
