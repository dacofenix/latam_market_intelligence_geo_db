'use strict';
// lib/acceptance.js: tolerances of each check (rule_tolerances) and the Bogotá axis test
// (rule_axis_order). The SQL of computeAcceptance() itself is covered by the smoke test.
const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fakePool } = require('./helpers/stub');

const pool = stubModule('db/pool.js', fakePool());
const { check, axisTest, AXIS_EXPECTED, JOIN_RULES } = require('../lib/acceptance');

describe('check(): tolerancias', () => {
  test('exacto por defecto', () => {
    const ok = check({ id: 'municipalities', expected: 1123, actual: 1123 });
    assert.equal(ok.ok, true);
    assert.equal(ok.difference, 0);
    assert.equal(ok.tolLabel, 'exacto');
    const off = check({ id: 'municipalities', expected: 1123, actual: 1122 });
    assert.equal(off.ok, false);
    assert.equal(off.difference, -1);
  });

  test('micronegocios: ±25 pasa, 26 no', () => {
    const base = { id: 'micro', expected: 5262313, tolerance: 25 };
    assert.equal(check({ ...base, actual: 5262313 + 25 }).ok, true);
    assert.equal(check({ ...base, actual: 5262313 - 25 }).ok, true);
    assert.equal(check({ ...base, actual: 5262313 + 26 }).ok, false);
    assert.equal(check({ ...base, actual: 5262313 - 26 }).ok, false);
    assert.equal(check({ ...base, actual: 5262313 }).tolLabel, '±25');
  });

  test('sin dato (NULL) nunca pasa', () => {
    const c = check({ id: 'schools', expected: 11111, actual: null });
    assert.equal(c.ok, false);
    assert.equal(c.difference, null);
  });

  test('respeta una etiqueta de tolerancia explícita', () => {
    assert.equal(check({ id: 'secop', expected: 33, actual: 33, tolLabel: 'todas' }).tolLabel, 'todas');
  });
});

describe('axisTest(): eje de Bogotá', () => {
  let row;
  beforeEach(() => {
    row = undefined;
    pool.calls.length = 0;
    pool.routes = [[/FROM geo_municipality WHERE municipality_code = \?/, () => (row ? [row] : [])]];
  });
  const bogota = (lat, lon) => { row = { municipality_code: '11001', name: 'Bogotá, D.C.', lat, lon, srid: 4326 }; };

  test('el valor esperado es lat 4.31 / lon -74.18 con tolerancia 0.01', () => {
    assert.deepEqual(AXIS_EXPECTED, { lat: 4.31, lon: -74.18, tolerance: 0.01 });
  });

  test('punto en el lugar correcto → ok (MySQL puede devolver texto)', async () => {
    bogota('4.3150', '-74.1830');
    const r = await axisTest();
    assert.equal(r.ok, true);
    assert.deepEqual(r.actual, { lat: 4.315, lon: -74.183, srid: 4326 });
    assert.deepEqual(pool.calls[0].params, ['11001']);
  });

  test('ejes invertidos (lon, lat) → falla', async () => {
    bogota(-74.18, 4.31);
    assert.equal((await axisTest()).ok, false);
  });

  test('fuera de la tolerancia → falla', async () => {
    bogota(4.33, -74.18);
    assert.equal((await axisTest()).ok, false);
    bogota(4.31, -74.2);
    assert.equal((await axisTest()).ok, false);
  });

  test('Bogotá sin punto o sin fila → falla con un mensaje', async () => {
    bogota(null, null);
    let r = await axisTest();
    assert.equal(r.ok, false);
    assert.equal(r.actual, null);
    assert.equal(r.message, 'Bogotá (11001) sin punto');
    row = undefined;
    r = await axisTest();
    assert.equal(r.ok, false);
    assert.equal(r.message, 'Bogotá (11001) sin punto');
  });
});

describe('JOIN_RULES', () => {
  test('cada regla une con una tabla geográfica y nombra su columna clave', () => {
    for (const r of JOIN_RULES) {
      assert.match(r.ref, /^geo_(department|municipality|zone) r ON /, `${r.table}.${r.column}`);
      if (r.table === 'fact_em2021_upz') continue; // unjoinedCodes() checks r.zone_id for it
      // Same parsing as unjoinedCodes(): 4th word of ref is "r.<column>".
      assert.match(r.ref.split(' ')[3], /^r\.[a-z_]+$/, `${r.table}.${r.column}`);
    }
  });

  test('las excepciones aprobadas tienen etiqueta', () => {
    const withException = JOIN_RULES.filter((r) => r.exception);
    assert.ok(withException.length >= 3);
    for (const r of withException) assert.ok(r.exceptionLabel, `${r.table}.${r.column}`);
  });
});
