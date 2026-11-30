'use strict';
require('dotenv').config();

const path = require('path');
const express = require('express');
const { errorHandler } = require('./lib/errors');
const { securityHeaders, apiLimiter, trustProxySetting } = require('./lib/security');

// Fatal errors: log the full stack, then exit so the process never keeps serving in an
// unknown state. Same outcome as Node's default for both events, but with a clear log line.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException\n', err && err.stack ? err.stack : err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandledRejection\n', reason && reason.stack ? reason.stack : reason);
  process.exit(1);
});

// Error responses never depend on NODE_ENV (lib/errors.js), but Express and its
// dependencies do: warn when the deployment does not set it.
if (process.env.NODE_ENV !== 'production') {
  console.warn(`[config] NODE_ENV=${process.env.NODE_ENV || '(sin definir)'}; en producción debe ser "production".`);
}

const app = express();
// Behind the /run/<projectId> proxy: req.ip must be the visitor (rate-limit key).
app.set('trust proxy', trustProxySetting());
app.disable('x-powered-by');
// helmet: CSP limited to the CDNs and map tiles the SPA uses, HSTS, nosniff, frame options.
app.use(securityHeaders());
app.use(express.json());

// Static frontend served at "/" (proxy strips /run/<projectId> prefix).
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(?:html|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

const pool = require('./db/pool');
const mapData = require('./lib/mapData');
const mapRoutes = require('./routes/map');
const operations = require('./lib/operations');
const { gracefulShutdown, failStaleBatches } = require('./lib/shutdown');

async function health(req, res) {
  try {
    const h = await mapData.getHealth();
    res.status(h.status === 'ok' ? 200 : 503).json(h);
  } catch (e) {
    console.error('[health]', e && e.stack ? e.stack : e);
    res.status(503).json({ status: 'error', error: 'Base de datos no disponible' });
  }
}
app.get('/health', health);
app.get('/api/health', health);

// Per-IP limit on every API call (static files and the health checks above are not limited).
app.use(['/api', '/v1'], apiLimiter);
app.use(mapRoutes);
app.use(require('./routes/v1'));

// Last middleware: errors passed to next() (malformed JSON bodies, static files…)
// become a safe JSON answer instead of Express's default HTML page with a stack trace.
app.use(errorHandler);

const PORT = process.env.PORT;
if (!PORT) {
  console.error('PORT env var not set; the runtime must inject it.');
  process.exit(1);
}
const server = app.listen(PORT, () => {
  console.log(`Geo DB Colombia listening on port ${PORT}`);
  afterListen();
});

// REL-02: a platform restart or deploy sends SIGTERM (Ctrl+C sends SIGINT). Stop taking
// connections, let in-flight requests and any load/validate finish, close the MySQL pool.
const shutdown = gracefulShutdown({ server, pool, operations });
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A load_batch left in 'running' by a process that was stopped mid-load is marked as
// failed before any new load can start (the clean-up holds the operations lock).
async function afterListen() {
  try {
    await operations.exclusive('limpieza de arranque', () => failStaleBatches(pool));
  } catch (e) {
    console.error('[startup] no se pudieron revisar los load_batch interrumpidos:', e && e.message ? e.message : e);
  }
  if (process.env.RELOAD_ON_BOOT === '1') reloadOnBoot();
}

// One-off reload inside the service (which has the DB_* vars). Same loader +
// validation as POST /v1/load. Errors are logged; the server keeps running.
async function reloadOnBoot() {
  const t0 = Date.now();
  console.log('[reload-on-boot] RELOAD_ON_BOOT=1 → running loadAll()');
  try {
    const { loadAll } = require('./lib/loader');
    const r = await operations.exclusive('reload-on-boot', () => loadAll({ log: (m) => console.log('[reload-on-boot]', String(m)) }));
    const v = r.validation;
    console.log(`[reload-on-boot] DONE batch #${r.batchId} rows=${r.rowsLoaded} `
      + (v ? `validation=${v.status} errors=${v.errors} passed=${v.passed}/${v.total}` : 'validation=skipped')
      + ` in ${Date.now() - t0} ms`);
  } catch (e) {
    console.error(`[reload-on-boot] FAILED${e.batchId ? ' (batch #' + e.batchId + ')' : ''}: ${e.message}`);
  }
}
