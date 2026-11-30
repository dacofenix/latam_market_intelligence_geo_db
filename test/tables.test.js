'use strict';
// lib/tables.js (Explorador de tablas): whitelist of tables and columns, hidden pe_* tables
// and geo_zone polygons for anonymous callers, bound search parameters, pagination.
const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fakePool } = require('./helpers/stub');

const pool = stubModule('db/pool.js', fakePool());
stubModule('lib/loader.js', { TABLE_ORDER: ['geo_department', 'geo_municipality', 'geo_zone', 'fact_companies_zone'] });
const tables = require('../lib/tables');

const COLUMNS = [
  ['fact_companies_zone', 'zone_id', 'varchar', 'PRI'], ['fact_companies_zone', 'companies_total', 'int', ''],
  ['geo_department', 'department_code', 'char', 'PRI'], ['geo_department', 'name', 'varchar', ''],
  ['geo_municipality', 'municipality_code', 'char', 'PRI'], ['geo_municipality', 'department_code', 'char', ''],
  ['geo_municipality', 'name', 'varchar', ''], ['geo_municipality', 'point', 'point', ''],
  ['geo_zone', 'zone_id', 'varchar', 'PRI'], ['geo_zone', 'municipality_code', 'char', ''], ['geo_zone', 'name', 'varchar', ''],
  ['geo_zone', 'geojson', 'longtext', ''], ['geo_zone', 'geometry', 'multipolygon', ''],
  ['load_batch', 'id', 'int', 'PRI'], ['load_batch', 'status', 'varchar', ''],
  ['pe_source_registry', 'id', 'int', 'PRI'], ['pe_source_registry', 'license', 'varchar', ''],
  ['bad-name', 'x', 'int', ''],
].map(([t, c, dt, ck]) => ({ t, c, dt, ck }));
const COUNTS = { fact_companies_zone: 2, geo_department: 33, geo_municipality: 30, geo_zone: 88, load_batch: 9, pe_source_registry: 4 };

let pageRows;
beforeEach(() => {
  tables.invalidateCache();
  pool.calls.length = 0;
  pageRows = [];
  pool.routes = [
    [/information_schema\.COLUMNS/, COLUMNS],
    [/FROM meta_sources/, [
      { table_name: 'geo_department', description: 'Departamentos', source: 'DANE', year: 2018 },
      { table_name: 'pe_source_registry', description: 'Perú', source: 'INEI', year: 2024 },
    ]],
    [/^SELECT COUNT\(\*\) AS n FROM `(\w+)`/, (sql) => [{ n: COUNTS[sql.match(/FROM `(\w+)`/)[1]] }]],
    [/^SELECT zone_id FROM geo_zone WHERE geometry IS NULL/, [{ zone_id: 'MED-99' }]],
    [/ LIMIT 25 OFFSET \d+$/, () => pageRows],
  ];
});

const selectSql = () => pool.calls.find((c) => /LIMIT 25 OFFSET/.test(c.sql));

describe('listTables', () => {
  test('anónimo: sin tablas pe_* ni polígonos de geo_zone', async () => {
    const r = await tables.listTables();
    const names = r.tables.map((t) => t.table_name);
    assert.deepEqual(names, ['fact_companies_zone', 'geo_department', 'geo_municipality', 'geo_zone', 'load_batch']);
    const zone = r.tables.find((t) => t.table_name === 'geo_zone');
    assert.deepEqual(zone.geometry_columns, []);
    assert.equal(zone.columns, 3);
    const dep = r.tables.find((t) => t.table_name === 'geo_department');
    assert.deepEqual([dep.registered, dep.source_name, dep.year, dep.rows], [true, 'DANE', 2018, 33]);
    assert.equal(r.tables.find((t) => t.table_name === 'load_batch').kind, 'system');
    assert.equal(r.totals.tables, 5);
    assert.equal(r.totals.rows, 2 + 33 + 30 + 88 + 9);
  });

  test('con token de administrador: todas las tablas y las columnas de geometría', async () => {
    const r = await tables.listTables({ admin: true });
    assert.ok(r.tables.some((t) => t.table_name === 'pe_source_registry'));
    assert.ok(!r.tables.some((t) => t.table_name === 'bad-name'), 'nombres fuera de la lista blanca nunca salen');
    assert.deepEqual(r.tables.find((t) => t.table_name === 'geo_zone').geometry_columns, ['geojson', 'geometry']);
  });
});

describe('tableRows', () => {
  test('nombre de tabla no válido → 400', async () => {
    for (const name of ['geo_zone;DROP TABLE x', '../geo_zone', '', 'a'.repeat(65)]) {
      await assert.rejects(tables.tableRows(name, 1, ''), (e) => e.status === 400, JSON.stringify(name));
    }
    assert.equal(pool.calls.length, 0, 'no llega a la base de datos');
  });

  test('una tabla oculta responde igual que una que no existe', async () => {
    await assert.rejects(tables.tableRows('pe_source_registry', 1, ''),
      (e) => e.status === 404 && e.message === 'Tabla no encontrada: pe_source_registry');
    await assert.rejects(tables.tableRows('no_existe', 1, ''),
      (e) => e.status === 404 && e.message === 'Tabla no encontrada: no_existe');
    const r = await tables.tableRows('pe_source_registry', 1, '', { admin: true });
    assert.equal(r.table, 'pe_source_registry');
  });

  test('geo_zone anónimo: no pide ni devuelve geojson ni geometry', async () => {
    pageRows = [{ zone_id: 'BOG-01', municipality_code: '11001', name: 'Usaquén', geojson: '{}', geometry: 'MULTIPOLYGON' }];
    const r = await tables.tableRows('geo_zone', 1, '');
    assert.doesNotMatch(selectSql().sql, /geojson|geometry/);
    assert.deepEqual(r.columns.map((c) => c.name), ['zone_id', 'municipality_code', 'name']);
    assert.deepEqual(Object.keys(r.rows[0]).filter((k) => !k.startsWith('__')), ['zone_id', 'municipality_code', 'name']);
  });

  test('geo_zone con token: geometría como texto long-lat y recortada', async () => {
    pageRows = [{ zone_id: 'MED-01', municipality_code: '05001', name: 'Popular', geojson: 'x'.repeat(200), geometry: 'MULTIPOLYGON(((1 2)))' }];
    const r = await tables.tableRows('geo_zone', 1, '', { admin: true });
    assert.match(selectSql().sql, /LEFT\(ST_AsText\(`geometry`, 'axis-order=long-lat'\), 91\) AS `geometry`/);
    assert.match(selectSql().sql, /LEFT\(`geojson`, 121\) AS `geojson`/);
    assert.equal(r.rows[0].geojson.length, 121);
    assert.ok(r.rows[0].geojson.endsWith('…'));
    assert.deepEqual(r.truncated_columns, ['geojson']);
  });

  test('búsqueda: parámetros enlazados con % y _ escapados, solo en columnas de texto', async () => {
    const r = await tables.tableRows('geo_municipality', 1, '  50%_x  ');
    assert.equal(r.q, '50%_x');
    assert.deepEqual(r.search_columns, ['municipality_code', 'department_code', 'name']);
    const { sql, params } = selectSql();
    assert.match(sql, /WHERE `municipality_code` LIKE \? OR `department_code` LIKE \? OR `name` LIKE \?/);
    assert.doesNotMatch(sql, /50%_x/, 'el texto buscado nunca entra en el SQL');
    assert.deepEqual(params, ['%50\\%\\_x%', '%50\\%\\_x%', '%50\\%\\_x%']);
  });

  test('búsqueda limitada a 100 caracteres', async () => {
    const r = await tables.tableRows('geo_municipality', 1, 'b'.repeat(300));
    assert.equal(r.q.length, 100);
  });

  test('paginación: página no válida → 1; página de más → la última', async () => {
    let r = await tables.tableRows('geo_municipality', 'abc', '');
    assert.equal(r.page, 1);
    assert.match(selectSql().sql, /LIMIT 25 OFFSET 0$/);
    pool.calls.length = 0;
    r = await tables.tableRows('geo_municipality', '99', '');
    assert.deepEqual([r.page, r.pages, r.total], [2, 2, 30]);
    assert.match(selectSql().sql, /LIMIT 25 OFFSET 25$/);
  });

  test('marca las excepciones aprobadas «sin geografía»', async () => {
    pageRows = [{ zone_id: 'BOG-00', companies_total: 5 }, { zone_id: 'MED-99', companies_total: 1 }, { zone_id: 'BOG-01', companies_total: 7 }];
    const r = await tables.tableRows('fact_companies_zone', 1, '');
    assert.equal(r.rows[0].__exception_reason, 'BOG-00 · Sin localidad (sin fila en geo_zone)');
    assert.equal(r.rows[1].__exception_reason, 'Zona sin polígono en geo_zone');
    assert.equal(r.rows[2].__is_exception, false);
    assert.equal(r.exceptions_on_page, 2);
  });
});
