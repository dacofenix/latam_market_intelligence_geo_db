'use strict';
// One write operation at a time: POST /v1/load, POST /v1/validate, RELOAD_ON_BOOT and the
// startup clean-up of interrupted batches all share this lock. Graceful shutdown (REL-02,
// lib/shutdown.js) reads currentOperation() to wait for it, and calls close() so no new
// operation starts while the service is stopping.
const { httpError } = require('./errors');

let current = null;
let closing = false;

function currentOperation() {
  return current;
}

async function exclusive(name, fn) {
  if (closing) throw httpError(503, 'El servicio se está reiniciando. Vuelva a intentarlo en un minuto.');
  if (current) throw httpError(409, `Operación en curso: ${current}`);
  current = name;
  try {
    return await fn();
  } finally {
    current = null;
  }
}

function close() {
  closing = true;
}

module.exports = { exclusive, currentOperation, close };
