'use strict';
// Graceful shutdown (hardening REL-02).
// On SIGTERM/SIGINT: refuse new write operations, stop accepting connections, let in-flight
// requests and any running load/validate finish, close the MySQL pool and exit 0.
// A hard timer (SHUTDOWN_TIMEOUT_MS, default 15 s) exits with code 1 if that takes too long:
// MySQL then rolls back the open load transaction, and the next start marks that
// load_batch as failed (failStaleBatches).

const STALE_NOTE = 'Interrumpido: el servicio se detuvo o se reinició antes de terminar la carga o la validación.';

const positive = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gracefulShutdown({
  server,
  pool,
  operations,
  timeoutMs = positive(process.env.SHUTDOWN_TIMEOUT_MS, 15000),
  log = console,
  exit = (code) => process.exit(code),
}) {
  let running = null;
  return function shutdown(signal) {
    if (running) {
      log.log(`[shutdown] ${signal} recibido otra vez; el cierre ya está en curso`);
      return running;
    }
    running = (async () => {
      const t0 = Date.now();
      log.log(`[shutdown] ${signal}: no se aceptan conexiones nuevas; esperando las peticiones en curso`);
      const timer = setTimeout(() => {
        const op = operations.currentOperation();
        log.error(`[shutdown] tiempo agotado (${timeoutMs} ms)${op ? ` con «${op}» en curso` : ''}; salida forzada`);
        exit(1);
      }, timeoutMs);

      operations.close();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // Keep-alive connections from the proxy that become idle once their request ends
      // would otherwise hold server.close() until keepAliveTimeout.
      const closeIdle = () => { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); };
      closeIdle();
      const idleTimer = setInterval(closeIdle, 200);

      const op = operations.currentOperation();
      if (op) log.log(`[shutdown] esperando a que termine «${op}»`);
      while (operations.currentOperation()) await sleep(200);
      await closed;
      clearInterval(idleTimer);

      try {
        await pool.end();
      } catch (e) {
        log.error('[shutdown] no se pudo cerrar el pool de MySQL:', e && e.message ? e.message : e);
      }
      clearTimeout(timer);
      log.log(`[shutdown] cierre ordenado en ${Date.now() - t0} ms`);
      exit(0);
    })();
    return running;
  };
}

// Run once at startup, before any load can start (it holds the operations lock): a batch
// still 'running' was left by a process that stopped mid-load or mid-validation.
async function failStaleBatches(pool, log = console) {
  const [r] = await pool.query(
    `UPDATE load_batch
        SET status = 'failed', finished_at = COALESCE(finished_at, NOW()),
            notes = CONCAT_WS(' | ', NULLIF(notes, ''), ?)
      WHERE status = 'running'`, [STALE_NOTE]);
  const n = r && r.affectedRows ? r.affectedRows : 0;
  if (n) log.warn(`[startup] ${n} load_batch en 'running' de un arranque anterior; marcados como 'failed'`);
  return n;
}

module.exports = { gracefulShutdown, failStaleBatches, STALE_NOTE };
