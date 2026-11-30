'use strict';
// Shared HTTP error handling (hardening REL-01 / CFG-02).
// Only deliberate client errors (4xx with e.status, e.g. httpError(400, '…')) reach the
// browser with their message. Anything else is logged in full on the server and answered
// with a generic text plus an error_id to find it in the log, so MySQL / driver messages
// (table names, SQL, hosts, users) never leave the server — whatever NODE_ENV says.
const crypto = require('crypto');

const GENERIC_MESSAGE = 'Error interno del servidor';
const BUSY_MESSAGE = 'La base de datos está ocupada o no responde. Vuelva a intentarlo en unos segundos.';

// Passing database conditions answer 503 + Retry-After instead of 500 (hardening REL-03):
// pool queue full, SELECT stopped by max_execution_time, connect timeout, connection lost or
// refused, too many connections. The request can simply be repeated.
const TRANSIENT_DB_CODES = new Set(['ER_QUERY_TIMEOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ETIMEDOUT',
  'ECONNREFUSED', 'ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'ER_CON_COUNT_ERROR']);
function isTransientDbError(e) {
  return !!e && (TRANSIENT_DB_CODES.has(e.code) || e.message === 'Queue limit reached.');
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  e.expose = status < 500; // same convention as http-errors / body-parser
  return e;
}

function isClientError(e) {
  return !!e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500;
}

function logError(scope, req, e) {
  const id = crypto.randomUUID();
  console.error(`[${scope}] error ${id} ${req.method} ${req.originalUrl}\n`, e && e.stack ? e.stack : e);
  return id;
}

function sendError(scope, req, res, e) {
  if (isClientError(e)) return res.status(e.status).json({ error: e.message });
  const id = logError(scope, req, e);
  if (res.headersSent) return undefined;
  if (isTransientDbError(e)) {
    res.set('Retry-After', '5');
    return res.status(503).json({ error: BUSY_MESSAGE, error_id: id });
  }
  return res.status(500).json({ error: GENERIC_MESSAGE, error_id: id });
}

// Wraps an async handler whose return value is the JSON body.
// Usage: const wrap = jsonHandler('v1'); router.get('/x', wrap(async (req) => ({ … })));
function jsonHandler(scope) {
  return (fn) => async (req, res) => {
    try {
      res.json(await fn(req, res));
    } catch (e) {
      sendError(scope, req, res, e);
    }
  };
}

// Final Express middleware (4 arguments): errors passed to next(), e.g. a malformed JSON
// body from express.json() or a failure in express.static. Mount it after every router.
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = err && (err.status || err.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    let message = 'Solicitud no válida';
    if (err.type === 'entity.parse.failed') message = 'El cuerpo de la petición no es JSON válido';
    else if (err.type === 'entity.too.large') message = 'El cuerpo de la petición es demasiado grande';
    else if (err.expose && err.message) message = err.message;
    return res.status(status).json({ error: message });
  }
  return sendError('app', req, res, err);
}

module.exports = {
  httpError, isClientError, isTransientDbError, sendError, jsonHandler, errorHandler, GENERIC_MESSAGE, BUSY_MESSAGE,
};
