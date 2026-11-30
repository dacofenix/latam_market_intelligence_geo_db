'use strict';
// mysql2/promise pool. Reads DATABASE_URL (runtime-injected, wins over .env),
// otherwise DB_* / MYSQL_* vars. No localhost or port fallback: if the
// settings are missing we fail loudly instead of silently trying localhost.
// multipleStatements is deliberately disabled.
//
// Limits (hardening REL-03 / DB-02); each one can be changed with the env var shown:
// - DB_CONNECTION_LIMIT (10) connections. DB_QUEUE_LIMIT (50) requests may wait for one;
//   beyond that mysql2 fails at once ("Queue limit reached.") and the API answers 503.
// - DB_CONNECT_TIMEOUT_MS (10000) to open a connection. Idle connections close after
//   DB_IDLE_TIMEOUT_MS (60000); TCP keep-alive detects connections that died.
// - DB_QUERY_TIMEOUT_MS (15000): MySQL max_execution_time for read-only SELECTs, set on every
//   new connection. MySQL stops a slower SELECT (ER_QUERY_TIMEOUT) and the connection stays
//   usable; INSERT, UPDATE and DDL (loader, migrations) are not limited. mysql2's own
//   per-query `timeout` is not used: it only stops waiting on the client, while the query
//   keeps running on the server and holds the connection.
require('dotenv').config();
const mysql = require('mysql2/promise');

const positiveInt = (v, fallback) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

function dbLimits(env = process.env) {
  return {
    connectionLimit: positiveInt(env.DB_CONNECTION_LIMIT, 10),
    queueLimit: positiveInt(env.DB_QUEUE_LIMIT, 50),
    connectTimeout: positiveInt(env.DB_CONNECT_TIMEOUT_MS, 10000),
    idleTimeout: positiveInt(env.DB_IDLE_TIMEOUT_MS, 60000),
    queryTimeoutMs: positiveInt(env.DB_QUERY_TIMEOUT_MS, 15000),
  };
}

function missingDbSettings(env = process.env) {
  if (env.DATABASE_URL) return [];
  const missing = [];
  if (!(env.DB_HOST || env.MYSQL_HOST)) missing.push('DB_HOST');
  if (!(env.DB_USER || env.MYSQL_USER)) missing.push('DB_USER');
  if (!(env.DB_NAME || env.DB_DATABASE || env.MYSQL_DATABASE)) missing.push('DB_NAME');
  return missing;
}

function buildConfig(env = process.env) {
  const limits = dbLimits(env);
  const common = {
    waitForConnections: true,
    connectionLimit: limits.connectionLimit,
    maxIdle: limits.connectionLimit,
    idleTimeout: limits.idleTimeout,
    queueLimit: limits.queueLimit,
    connectTimeout: limits.connectTimeout,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    multipleStatements: false,
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true,
  };
  if (env.DATABASE_URL) {
    return { uri: env.DATABASE_URL, ...common };
  }
  const missing = missingDbSettings(env);
  if (missing.length) {
    throw new Error(
      'Database settings missing: set DATABASE_URL, or DB_HOST/DB_USER/DB_NAME '
      + `(missing: ${missing.join(', ')}). These are injected automatically only for the app service.`
    );
  }
  const config = {
    host: env.DB_HOST || env.MYSQL_HOST,
    user: env.DB_USER || env.MYSQL_USER,
    password: env.DB_PASSWORD || env.MYSQL_PASSWORD,
    database: env.DB_NAME || env.DB_DATABASE || env.MYSQL_DATABASE,
    ...common,
  };
  const port = env.DB_PORT || env.MYSQL_PORT;
  if (port) config.port = Number(port);
  return config;
}

// Handler for the pool's 'connection' event: runs on every new connection before its first
// query (mysql2 runs a connection's commands in order). If MySQL rejects the setting it warns
// once and the app keeps working, only without the server-side SELECT limit.
function sessionSetup(limits, log = console) {
  let warned = false;
  let announced = false;
  return function onConnection(conn) {
    conn.query(`SET SESSION max_execution_time = ${limits.queryTimeoutMs}`, (err) => {
      if (err) {
        if (!warned) {
          warned = true;
          log.warn(`[db] no se pudo fijar max_execution_time (${err.code || 'error'}); los SELECT no tienen tope de tiempo en el servidor`);
        }
        return;
      }
      if (!announced) {
        announced = true;
        log.log(`[db] límites: ${limits.connectionLimit} conexiones, cola de ${limits.queueLimit}, `
          + `conexión ${limits.connectTimeout} ms, SELECT ${limits.queryTimeoutMs} ms`);
      }
    });
  };
}

// Read-only queries can be retried once when the pooled connection died between requests.
// Timeouts and a full queue are not retried: a retry would only add load.
const RETRYABLE_CODES = new Set(['PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'EPIPE']);
async function retryOnce(fn, delayMs = 100) {
  try {
    return await fn();
  } catch (e) {
    if (!e || !RETRYABLE_CODES.has(e.code)) throw e;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return fn();
  }
}

const pool = mysql.createPool(buildConfig());
pool.on('connection', sessionSetup(dbLimits()));

module.exports = pool;
module.exports.missingDbSettings = missingDbSettings;
module.exports.buildConfig = buildConfig;
module.exports.dbLimits = dbLimits;
module.exports.sessionSetup = sessionSetup;
module.exports.retryOnce = retryOnce;
