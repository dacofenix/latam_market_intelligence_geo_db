'use strict';
// lib/compare.js (rule_compare_same_level): 2 to 4 places of the same level, values taken
// from the same indicator functions as the map. Pool and lib/mapData.js are replaced.
const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, fakePool } = require('./helpers/stub');

const IND = [
  { key: 'schools', label: 'Colegios', unit: 'n', table: 'fact_schools_municipality', column: 'schools', source: { name: 'MEN', year: 2024 } },
  { key: 'companies', label: 'Empresas', unit: 'n', table: 'fact_companies_chamber', column: 'companies', source: { name: 'Confecámaras', year: 2024 } },
];
const mapCalls = [];
stubModule('lib/mapData.js', {
  getDepartments: async ({ persona }) => {
    mapCalls.push(['departments', persona]);
    return { persona: persona || null, indicators: IND, features: [
      { properties: { department_code: '05', values: { schools: 100, companies: 5000 } } },
      { properties: { department_code: '11', values: { schools: 200, companies: 9000 } } },
    ] };
  },
  getMunicipalities: async ({ persona }) => {
    mapCalls.push(['municipalities', persona]);
    return { persona: persona || null, indicators: IND, municipalities: [
      { municipality_code: '05001', values: { schools: 10, companies: '2500' } },
      { municipality_code: '11001', values: { schools: 20, companies: 'n.a.' } },
    ] };
  },
  getLocalidades: async ({ persona }) => {
    mapCalls.push(['localidades', persona]);
    return { persona: persona || null, indicators: IND, features: [
      { properties: { zone_id: 'BOG-01', values: { schools: 3 } } },
    ] };
  },
});
const pool = stubModule('db/pool.js', fakePool());
const { compare, listPlaces, LEVELS } = require('../lib/compare');

beforeEach(() => {
  mapCalls.length = 0;
  pool.calls.length = 0;
  pool.routes = [
    [/FROM geo_department ORDER BY name/, [
      { id: '05', code: '05', name: 'Antioquia' },
      { id: '11', code: '11', name: 'Bogotá, D.C.' },
      { id: '76', code: '76', name: 'Valle del Cauca' },
    ]],
    [/FROM geo_municipality m/, [
      { id: '05001', code: '05001', name: 'Medellín', parent: 'Antioquia' },
      { id: '11001', code: '11001', name: 'Bogotá, D.C.', parent: 'Bogotá, D.C.' },
      { id: '27493', code: '27493', name: 'Nuevo Belén de Bajirá', parent: 'Chocó' },
      { id: '76001', code: '76001', name: 'Cali', parent: 'Valle del Cauca' },
      { id: '08001', code: '08001', name: 'Barranquilla', parent: 'Atlántico' },
    ]],
    [/FROM geo_zone/, [
      { id: 'BOG-01', code: '01', name: 'Usaquén' },
      { id: 'BOG-02', code: '02', name: 'Chapinero' },
    ]],
  ];
});

const badRequest = (re) => (e) => e.status === 400 && re.test(e.message);

describe('listPlaces', () => {
  test('nivel no válido → 400', async () => {
    await assert.rejects(listPlaces('pais'), badRequest(/Nivel no válido/));
  });

  test('códigos como texto (ceros a la izquierda) y parent null si no hay', async () => {
    const r = await listPlaces('department');
    assert.equal(r.level_label, LEVELS.department);
    assert.equal(r.count, 3);
    assert.deepEqual(r.places[0], { id: '05', code: '05', name: 'Antioquia', parent: null });
  });

  test('localidades: solo las de Bogotá', async () => {
    const r = await listPlaces('localidad');
    assert.equal(r.count, 2);
    assert.match(pool.calls[0].sql, /municipality_code = '11001' AND zone_type = 'localidad'/);
  });
});

describe('compare', () => {
  test('nivel no válido → 400', async () => {
    await assert.rejects(compare({ level: 'pais', ids: '05,11' }), badRequest(/Nivel no válido/));
  });

  for (const [title, ids] of [
    ['un solo lugar', '05001'],
    ['un lugar repetido cuenta una vez', '05001,05001'],
    ['más de 4 lugares', '05001,11001,27493,76001,08001'],
    ['ningún lugar', ''],
  ]) {
    test(`${title} → 400`, async () => {
      await assert.rejects(compare({ level: 'municipality', ids }), badRequest(/^Seleccione de 2 a 4 lugares del mismo nivel\.$/));
      assert.equal(mapCalls.length, 0);
    });
  }

  test('un lugar de otro nivel → 400 que lo nombra', async () => {
    await assert.rejects(compare({ level: 'department', ids: '05,05001' }),
      badRequest(/Los lugares 05001 no pertenecen al nivel «Departamentos»/));
  });

  test('ciudades: respeta el orden y deja null lo que no tiene dato (27493, n.a.)', async () => {
    const r = await compare({ level: 'municipality', ids: ['11001', '05001', '27493'], persona: 'Desarrollador' });
    assert.deepEqual(r.places.map((p) => p.id), ['11001', '05001', '27493']);
    assert.equal(r.level_label, 'Ciudades');
    assert.equal(r.persona, 'Desarrollador');
    assert.deepEqual(mapCalls, [['municipalities', 'Desarrollador']]);
    const byKey = Object.fromEntries(r.indicators.map((i) => [i.key, i]));
    assert.deepEqual(byKey.schools.values, [20, 10, null]);
    assert.deepEqual(byKey.companies.values, [null, 2500, null]);
    assert.deepEqual(byKey.schools.source, { name: 'MEN', year: 2024 });
    assert.match(r.note, /agregados/);
  });

  test('departamentos: ids separados por comas con espacios', async () => {
    const r = await compare({ level: 'department', ids: ' 05 , 11 ' });
    assert.deepEqual(r.indicators[0].values, [100, 200]);
    assert.equal(r.persona_note, null);
  });

  test('localidades: nota de fuente y null para la localidad sin dato', async () => {
    const r = await compare({ level: 'localidad', ids: 'BOG-01,BOG-02' });
    assert.deepEqual(r.indicators[0].values, [3, null]);
    assert.match(r.persona_note, /Encuesta Multipropósito 2021/);
  });
});
