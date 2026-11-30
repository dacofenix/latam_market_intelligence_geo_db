'use strict';
// Read-only map API (rule_map_api_readonly): only GET, only aggregates.
const express = require('express');
const data = require('../lib/mapData');
const cmp = require('../lib/compare');
const peru = require('../lib/peruData');
const mexico = require('../lib/mexicoData');
const argentina = require('../lib/argentinaData');
const { jsonHandler } = require('../lib/errors');

const router = express.Router();

// 4xx (unknown persona, bad compare selection…) keep their message; anything else is
// logged with its stack and answered with a generic 500 (no MySQL text to the browser).
const wrap = jsonHandler('map');

router.get('/api/map/departments', wrap((req) => data.getDepartments({ persona: req.query.persona })));
router.get('/api/map/municipalities', wrap((req) => data.getMunicipalities({ persona: req.query.persona })));
router.get('/api/map/localidades', wrap((req) => data.getLocalidades({ persona: req.query.persona })));
router.get('/api/personas', wrap(() => data.getPersonas()));
router.get('/api/peru/map', wrap(() => peru.getMap()));
router.get('/api/peru/departments', wrap(() => peru.getDepartmentMap()));
router.get('/api/peru/districts', wrap((req) => peru.getDistrictMap(req.query)));
router.get('/api/peru/schools', wrap((req) => peru.getSchools(req.query)));
router.get('/api/peru/layers', wrap(() => peru.layerSummary()));
router.get('/api/mexico/map', wrap(() => mexico.getMap()));
router.get('/api/mexico/states', wrap(() => mexico.getStateMap()));
router.get('/api/mexico/municipalities', wrap((req) => mexico.getMunicipalityMap(req.query)));
router.get('/api/mexico/zones', wrap(() => mexico.getZoneMap()));
router.get('/api/mexico/layers', wrap(() => mexico.layerSummary()));
router.get('/api/argentina/map', wrap(() => argentina.getMap()));
router.get('/api/argentina/provinces', wrap(() => argentina.getProvinceMap()));
router.get('/api/argentina/departments', wrap((req) => argentina.getDepartmentMap(req.query)));
router.get('/api/argentina/zones', wrap(() => argentina.getZoneMap()));
router.get('/api/argentina/layers', wrap(() => argentina.layerSummary()));
router.get('/api/compare/places', wrap((req) => cmp.listPlaces(req.query.level)));
router.get('/api/compare', wrap((req) => cmp.compare({ level: req.query.level, ids: req.query.ids, persona: req.query.persona })));

module.exports = router;
