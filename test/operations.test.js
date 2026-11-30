'use strict';
// lib/operations.js: one write operation (load / validate / reload-on-boot) at a time.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers/stub');

test('una operación a la vez: la segunda recibe 409 con el nombre de la que corre', async () => {
  const ops = load('lib/operations.js');
  let release;
  const first = ops.exclusive('load', () => new Promise((resolve) => { release = resolve; }));
  assert.equal(ops.currentOperation(), 'load');
  await assert.rejects(ops.exclusive('validate', async () => 1),
    (e) => e.status === 409 && e.message === 'Operación en curso: load');
  release('hecho');
  assert.equal(await first, 'hecho');
  assert.equal(ops.currentOperation(), null);
  assert.equal(await ops.exclusive('validate', async () => 'ok'), 'ok');
});

test('libera el candado aunque la operación falle', async () => {
  const ops = load('lib/operations.js');
  await assert.rejects(ops.exclusive('load', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(ops.currentOperation(), null);
});

test('después de close() responde 503 y no ejecuta nada', async () => {
  const ops = load('lib/operations.js');
  ops.close();
  let ran = false;
  await assert.rejects(ops.exclusive('load', async () => { ran = true; }),
    (e) => e.status === 503 && /reiniciando/.test(e.message));
  assert.equal(ran, false);
});
