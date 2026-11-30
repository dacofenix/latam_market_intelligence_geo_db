'use strict';
// lib/validation.js: turns the acceptance result into validation_issue rows and sets the
// load_batch status. computeAcceptance() is replaced by a prepared result.
const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fakePool } = require('./helpers/stub');

let state;
const pool = stubModule('db/pool.js', fakePool());
stubModule('lib/acceptance.js', {
  computeAcceptance: async () => state.result,
  latestBatchId: async () => state.latest,
});
const { validateBatch } = require('../lib/validation');

const AXIS = { lat: 4.31, lon: -74.18, tolerance: 0.01 };
function greenResult() {
  return {
    checks: [
      { id: 'municipalities', ok: true, table: 'geo_municipality', label: 'Municipios', expected: 1123, actual: 1123, difference: 0, tolLabel: 'exacto' },
      { id: 'micro', ok: true, table: 'fact_micro_department', label: 'Micronegocios por departamento', expected: 5262313, actual: 5262330, difference: 17, tolLabel: '±25' },
      { id: 'unjoined', ok: true, table: '* (todas las fact_)', label: 'Códigos sin unir', expected: 0, actual: 0, difference: 0, tolLabel: 'exacto' },
    ],
    passed: 3,
    total: 3,
    axis: { ok: true, expected: AXIS, actual: { lat: 4.315, lon: -74.183, srid: 4326 } },
    exceptions: [
      { table: 'fact_companies_zone', column: 'zone_id', code: 'BOG-00', n: 1, message: 'BOG-00 (Sin localidad) sin fila en geo_zone (excepción aprobada)' },
      { table: 'geo_municipality', column: 'point', code: '27493', n: 1, message: 'Nuevo Belén de Bajirá (27493) cargado sin punto; no aparece en el mapa' },
    ],
    unjoined: [],
    missingSources: [],
    accepted: true,
  };
}

const COLS = ['batch_id', 'issue_type', 'severity', 'table_name', 'column_name', 'code_value', 'expected_value', 'actual_value', 'message'];
const inserted = () => pool.calls.filter((c) => /INSERT INTO validation_issue/.test(c.sql))
  .map((c) => Object.fromEntries(COLS.map((k, i) => [k, c.params[i]])));
const batchUpdate = () => pool.calls.find((c) => /^UPDATE load_batch/.test(c.sql));

beforeEach(() => {
  state = { result: greenResult(), latest: 9 };
  pool.calls.length = 0;
  pool.connections.length = 0;
  pool.routes = [
    [/^SELECT id FROM load_batch WHERE id = \?/, (sql, [id]) => (id === 404 ? [] : [{ id }])],
    [/^DELETE FROM validation_issue/, { affectedRows: 0 }],
    [/INSERT INTO validation_issue/, { insertId: 1 }],
    [/^UPDATE load_batch/, { affectedRows: 1 }],
  ];
});

describe('validateBatch', () => {
  test("todo en verde → 'validated'; las excepciones aprobadas quedan como info", async () => {
    const r = await validateBatch();
    assert.equal(r.batchId, 9, 'sin id usa el último load_batch');
    assert.equal(r.status, 'validated');
    assert.equal(r.errors, 0);
    assert.equal(r.infos, 2);
    const rows = inserted();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((i) => i.severity === 'info' && i.issue_type === 'no_geography_exception' && i.batch_id === 9));
    assert.equal(rows[1].code_value, '27493');
    assert.match(rows[1].message, / — 1 filas$/);
    const [status, note, id] = batchUpdate().params;
    assert.equal(status, 'validated');
    assert.equal(id, 9);
    assert.match(note, /3\/3 comprobaciones, eje OK, 0 errores, 2 excepciones aprobadas/);
    const [conn] = pool.connections;
    assert.deepEqual(conn.log, ['BEGIN', 'DELETE', 'INSERT', 'INSERT', 'UPDATE', 'COMMIT']);
    assert.equal(conn.released, true);
  });

  test('valida el lote que se indica', async () => {
    assert.equal((await validateBatch(5)).batchId, 5);
    assert.deepEqual(pool.calls.find((c) => /^DELETE/.test(c.sql)).params, [5]);
  });

  test('un total fuera de tolerancia es total_mismatch y un conteo es count_mismatch', async () => {
    const micro = state.result.checks[1];
    Object.assign(micro, { ok: false, actual: 5262340, difference: 27 });
    state.result.checks.push({ id: 'zones', ok: false, table: 'geo_zone', label: 'Zonas urbanas', expected: 88, actual: 87, difference: -1, tolLabel: 'exacto' });
    state.result.accepted = false;
    const r = await validateBatch();
    assert.equal(r.status, 'failed');
    assert.equal(r.errors, 2);
    const errors = inserted().filter((i) => i.severity === 'error');
    const total = errors.find((i) => i.table_name === 'fact_micro_department');
    assert.equal(total.issue_type, 'total_mismatch');
    assert.equal(total.expected_value, '5262313');
    assert.equal(total.actual_value, '5262340');
    assert.match(total.message, /diferencia 27, tolerancia ±25/);
    assert.equal(errors.find((i) => i.table_name === 'geo_zone').issue_type, 'count_mismatch');
    assert.equal(batchUpdate().params[0], 'failed');
  });

  test('códigos sin unir: una fila por código, NULL visible y como máximo 50 por columna', async () => {
    state.result.checks[2].ok = false;
    state.result.accepted = false;
    const codes = [{ code: null, n: 3 }, ...Array.from({ length: 60 }, (_, i) => ({ code: `99${String(i).padStart(3, '0')}`, n: 1 }))];
    state.result.unjoined = [{ table: 'fact_tech_events', column: 'municipality_code', unjoined: codes }];
    await validateBatch();
    const rows = inserted().filter((i) => i.issue_type === 'unjoined_code');
    assert.equal(rows.length, 50);
    assert.equal(rows[0].code_value, 'NULL');
    assert.equal(rows[0].expected_value, '0');
    assert.equal(rows[0].actual_value, '3');
    assert.match(rows[0].message, /fact_tech_events\.municipality_code = NULL no une/);
    assert.match(rows[1].message, /= '99000' no une/);
    assert.equal(inserted().filter((i) => i.issue_type === 'total_mismatch').length, 0,
      "el check 'unjoined' no se repite como total");
  });

  test('ejes invertidos → error rule_axis_order con los valores leídos', async () => {
    state.result.axis = { ok: false, expected: AXIS, actual: { lat: -74.18, lon: 4.31, srid: 4326 } };
    state.result.accepted = false;
    const r = await validateBatch();
    assert.equal(r.status, 'failed');
    const axis = inserted().find((i) => i.column_name === 'point' && i.severity === 'error');
    assert.equal(axis.issue_type, 'count_mismatch');
    assert.equal(axis.code_value, '11001');
    assert.equal(axis.expected_value, '4.31 / -74.18');
    assert.equal(axis.actual_value, '-74.1800 / 4.3100');
    assert.match(axis.message, /^rule_axis_order/);
    assert.match(batchUpdate().params[1], /eje FALLA/);
  });

  test('Bogotá sin punto → error de eje sin valor leído', async () => {
    state.result.axis = { ok: false, expected: AXIS, actual: null };
    state.result.accepted = false;
    await validateBatch();
    const axis = inserted().find((i) => i.column_name === 'point' && i.severity === 'error');
    assert.equal(axis.actual_value, null);
  });

  test('una tabla sin fuente y año → missing_source', async () => {
    state.result.missingSources = ['fact_tech_events'];
    state.result.accepted = false;
    await validateBatch();
    const row = inserted().find((i) => i.issue_type === 'missing_source');
    assert.equal(row.code_value, 'fact_tech_events');
    assert.equal(row.table_name, 'meta_sources');
  });

  test("sin errores pero no aceptado → 'failed'", async () => {
    state.result.accepted = false;
    assert.equal((await validateBatch()).status, 'failed');
  });

  test('recorta a 64 caracteres los valores que se guardan', async () => {
    state.result.exceptions = [{ table: 't', column: 'c', code: 'x'.repeat(100), n: 1, message: 'm' }];
    await validateBatch();
    assert.equal(inserted()[0].code_value.length, 64);
  });

  test('si falla una escritura: rollback, libera la conexión y propaga el error', async () => {
    pool.routes.splice(2, 1, [/INSERT INTO validation_issue/, () => { throw new Error('ER_LOCK_WAIT_TIMEOUT'); }]);
    await assert.rejects(validateBatch(), /ER_LOCK_WAIT_TIMEOUT/);
    const [conn] = pool.connections;
    assert.ok(conn.log.includes('ROLLBACK'));
    assert.ok(!conn.log.includes('COMMIT'));
    assert.equal(conn.released, true);
    assert.equal(batchUpdate(), undefined);
  });

  test('lote inexistente o sin lotes → error, sin tocar validation_issue', async () => {
    await assert.rejects(validateBatch(404), /load_batch #404 not found/);
    state.latest = null;
    await assert.rejects(validateBatch(), /No load_batch to validate/);
    assert.equal(pool.connections.length, 0);
  });
});
