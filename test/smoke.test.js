'use strict';
// Smoke test of a running service with its real database (replaces scripts/smoke.js and
// scripts/check-v1.js). Skipped unless SMOKE_BASE_URL points at the service, for example
// from the platform terminal:
//   SMOKE_BASE_URL=http://127.0.0.1:45051 npm run test:smoke
// Read-only: it never sends the admin token, so it cannot load or validate anything.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const BASE = String(process.env.SMOKE_BASE_URL || '').replace(/\/+$/, '');
const opts = { skip: BASE ? false : 'defina SMOKE_BASE_URL para probar un servicio en marcha', timeout: 60000 };

async function get(path, init) {
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}
const features = (j) => (j && (j.features || (j.geojson && j.geojson.features))) || [];
function firstCoord(geometry) {
  let c = geometry && geometry.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return c;
}

test('GET /health: servicio y base de datos disponibles', opts, async () => {
  const r = await get('/health');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.json.status, 'ok');
});

test('GET /: la página principal con cabeceras de seguridad', opts, async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.text, /table_explorer/);
  assert.match(r.text, /compare_view/);
  assert.ok(r.headers.get('content-security-policy'));
});

test('GET /api/map/departments: 33 departamentos en [lon, lat] con fuente y año', opts, async () => {
  const r = await get('/api/map/departments');
  assert.equal(r.status, 200);
  const f = features(r.json);
  assert.equal(f.length, 33);
  const [lon, lat] = firstCoord(f[0].geometry);
  assert.ok(lon < -60 && lon > -82 && lat > -5 && lat < 14, `coordenada ${lon}, ${lat}`);
  assert.match(r.text, /"source/);
  assert.match(r.text, /"year"/);
});

test('GET /api/map/localidades: zonas de las 5 ciudades; Sumapaz (BOG-20) excluida', opts, async () => {
  const r = await get('/api/map/localidades');
  assert.equal(r.status, 200);
  const byCity = {};
  for (const f of features(r.json)) {
    const code = f.properties.municipality_code;
    byCity[code] = (byCity[code] || 0) + 1;
  }
  // 88 zones in geo_zone (acceptance check «Zonas urbanas») minus the excluded one.
  assert.deepEqual(byCity, { '05001': 21, '08001': 5, '11001': 19, '68001': 20, '76001': 22 });
  assert.deepEqual(r.json.excluded_zones, ['BOG-20']);
});

test('GET /api/compare: 2 departamentos = 200, 1 = 400, niveles mezclados = 400', opts, async () => {
  const p = await get('/api/compare/places?level=department');
  assert.equal(p.status, 200);
  const [a, b] = p.json.places;
  assert.equal((await get(`/api/compare?level=department&ids=${a.id},${b.id}`)).status, 200);
  assert.equal((await get(`/api/compare?level=department&ids=${a.id}`)).status, 400);
  assert.equal((await get(`/api/compare?level=department&ids=${a.id},05001`)).status, 400);
});

test('GET /v1/acceptance: todas las comprobaciones en verde y eje de Bogotá correcto', opts, async () => {
  const r = await get('/v1/acceptance');
  assert.equal(r.status, 200);
  assert.ok(r.json.checks.length > 0);
  assert.ok(r.json.checks.every((c) => 'expected' in c && 'actual' in c));
  const failed = r.json.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.expected} vs ${c.actual}`);
  assert.deepEqual(failed, []);
  assert.equal(r.json.axis_test.ok, true);
  assert.equal(r.json.all_green, true);
});

test('GET /v1/batches/latest y /v1/issues responden', opts, async () => {
  const b = await get('/v1/batches/latest');
  assert.equal(b.status, 200);
  assert.ok(b.json.id);
  const i = await get('/v1/issues?severity=info');
  assert.equal(i.status, 200);
  assert.ok(Array.isArray(i.json.issues));
  assert.equal((await get('/v1/issues?severity=x')).status, 400);
});

test('GET /v1/tables (anónimo): sin tablas pe_* ni geometría de geo_zone', opts, async () => {
  const r = await get('/v1/tables');
  assert.equal(r.status, 200);
  const names = r.json.tables.map((t) => t.table_name);
  assert.deepEqual(names.filter((n) => n.startsWith('pe_')), []);
  assert.ok(r.json.tables.every((t) => 'rows' in t && 'year' in t));
  const zone = r.json.tables.find((t) => t.table_name === 'geo_zone');
  assert.deepEqual(zone.geometry_columns, []);
  assert.equal((await get('/v1/tables/pe_source_registry/rows')).status, 404);
});

test('GET /v1/tables/geo_municipality/rows?q=BOG: códigos como texto de 5 dígitos', opts, async () => {
  const r = await get('/v1/tables/geo_municipality/rows?q=BOG');
  assert.equal(r.status, 200);
  assert.ok(r.json.rows.length > 0);
  assert.ok(r.json.rows.every((x) => typeof x.municipality_code === 'string' && x.municipality_code.length === 5));
});

test('POST con JSON mal formado → 400 en JSON (no cuenta para el límite de cargas)', opts, async () => {
  const r = await get('/v1/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"batch_id":' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'El cuerpo de la petición no es JSON válido');
});
