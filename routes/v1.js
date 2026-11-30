'use strict';
// v1 data-quality API (Panel de aceptación):
//   GET  /v1/acceptance      → checks[], axis_test, all_green (lib/acceptance.js, read-only)
//   POST /v1/validate        → re-runs flow_validation on the latest load_batch
//   GET  /v1/batches/latest  → latest load_batch + issue counts
//   GET  /v1/issues          → validation_issue rows of a batch (?severity=error|info&batch_id=)
//   POST /v1/load            → reloads the 27 CSVs (lib/loader.js), then validates
//   GET  /v1/tables          → publishable tables: COUNT(*), meta_sources source/year, has_geo
//   GET  /v1/tables/:table/rows?page=&q= → 25-row pages (publishable tables only)
//   POST endpoints require x-admin-token; with it, the tables endpoints show every table.
const crypto = require('crypto');
const express = require('express');
const pool = require('../db/pool');
const { computeAcceptance } = require('../lib/acceptance');
const { validateBatch } = require('../lib/validation');
const { listTables, tableRows, invalidateCache } = require('../lib/tables');
const { httpError, jsonHandler } = require('../lib/errors');
const { adminLimiter } = require('../lib/security');
const { exclusive } = require('../lib/operations');

const router = express.Router();

// Only one write operation (validate / load / reload-on-boot) at a time: lib/operations.js
// (409 while another one runs, 503 while the service is shutting down).

// 4xx keep their message; anything else is logged and answered with a generic 500.
const wrap = jsonHandler('v1');

// Write endpoints (validate / load) are closed unless ADMIN_API_TOKEN is set in the
// service env and the caller sends the same value in the x-admin-token header.
// Without the variable they answer 403; loads then run only from scripts/load.js.
// The same token unlocks the full table catalog in the Explorador de tablas.
function hasAdminToken(req) {
  const token = process.env.ADMIN_API_TOKEN;
  if (!token) return false;
  const sent = Buffer.from(String(req.get('x-admin-token') || ''));
  const expected = Buffer.from(token);
  return sent.length === expected.length && crypto.timingSafeEqual(sent, expected);
}

function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_API_TOKEN) return res.status(403).json({ error: 'Operación deshabilitada en este entorno' });
  if (!hasAdminToken(req)) return res.status(401).json({ error: 'No autorizado' });
  next();
}

async function latestBatch() {
  const [[b]] = await pool.query(
    `SELECT id, country_code, source_file, status, rows_loaded, started_at, finished_at, notes
       FROM load_batch ORDER BY id DESC LIMIT 1`);
  if (!b) return null;
  const [[c]] = await pool.query(
    `SELECT COALESCE(SUM(severity = 'error'), 0) AS errors,
            COALESCE(SUM(severity = 'info'), 0)  AS infos,
            MAX(created_at) AS last_validation
       FROM validation_issue WHERE batch_id = ?`, [b.id]);
  const [[prev]] = await pool.query(
    'SELECT id, status, finished_at FROM load_batch WHERE id < ? ORDER BY id DESC LIMIT 1', [b.id]);
  return {
    ...b,
    errors: Number(c.errors),
    infos: Number(c.infos),
    last_validation: c.last_validation,
    previous: prev || null,
  };
}

router.get('/v1/acceptance', wrap(async () => {
  const r = await computeAcceptance();
  const batch = await latestBatch();
  return {
    batch,
    checks: r.checks,
    passed: r.passed,
    total: r.total,
    failed: r.total - r.passed,
    axis_test: r.axis,
    exceptions: r.exceptions,
    missing_sources: r.missingSources,
    department_polygons: { total: r.departmentPolygons.total, valid: r.departmentPolygons.valid, invalid: r.departmentPolygons.invalid },
    join_columns_checked: r.unjoined.length,
    all_green: r.accepted,
    computed_at: new Date().toISOString(),
  };
}));

// adminLimiter runs before requireAdmin: wrong-token attempts count against the limit too.
router.post('/v1/validate', adminLimiter, requireAdmin, wrap(async (req) => exclusive('validate', async () => {
  try {
    const batchId = req.body && req.body.batch_id ? Number(req.body.batch_id) : null;
    const r = await validateBatch(batchId);
    return {
      batch_id: r.batchId,
      status: r.status,
      errors: r.errors,
      infos: r.infos,
      passed: r.passed,
      total: r.total,
      axis_ok: r.axis.ok,
      all_green: r.accepted,
    };
  } finally {
    invalidateCache(); // validation_issue / load_batch row counts changed
  }
})));

router.get('/v1/batches/latest', wrap(async () => {
  const b = await latestBatch();
  if (!b) throw httpError(404, 'No hay ningún load_batch');
  return b;
}));

router.get('/v1/issues', wrap(async (req) => {
  const sev = req.query.severity ? String(req.query.severity) : '';
  if (sev && !['error', 'info'].includes(sev)) throw httpError(400, "severity debe ser 'error' o 'info'");
  let batchId = req.query.batch_id ? Number(req.query.batch_id) : null;
  if (!batchId) {
    const [[m]] = await pool.query('SELECT MAX(id) AS id FROM load_batch');
    batchId = m && m.id ? Number(m.id) : null;
  }
  if (!batchId) return { batch_id: null, issues: [], counts: { error: 0, info: 0 } };
  const params = [batchId];
  let where = 'batch_id = ?';
  if (sev) { where += ' AND severity = ?'; params.push(sev); }
  const [rows] = await pool.query(
    `SELECT id, batch_id, issue_type, severity, table_name, column_name, code_value,
            expected_value, actual_value, message, created_at
       FROM validation_issue WHERE ${where}
      ORDER BY FIELD(severity, 'error', 'info'), table_name, id LIMIT 500`, params);
  const [[c]] = await pool.query(
    `SELECT COALESCE(SUM(severity = 'error'), 0) AS e, COALESCE(SUM(severity = 'info'), 0) AS i
       FROM validation_issue WHERE batch_id = ?`, [batchId]);
  return { batch_id: batchId, severity: sev || null, counts: { error: Number(c.e), info: Number(c.i) }, issues: rows };
}));

// Anonymous callers see only the publishable tables (lib/tables.js PUBLIC_TABLES);
// a valid x-admin-token shows every table, including pe_* and zone polygons.
router.get('/v1/tables', wrap(async (req) => listTables({ admin: hasAdminToken(req) })));

router.get('/v1/tables/:table/rows', wrap(async (req) =>
  tableRows(req.params.table, req.query.page, req.query.q, { admin: hasAdminToken(req) })));

router.post('/v1/load', adminLimiter, requireAdmin, wrap(async () => exclusive('load', async () => {
  try {
    const { loadAll } = require('../lib/loader');
    const logs = [];
    const r = await loadAll({ log: (m) => logs.push(String(m)) });
    return {
      batch_id: r.batchId,
      rows_loaded: r.rowsLoaded,
      tables: r.report,
      validation: r.validation
        ? { status: r.validation.status, errors: r.validation.errors, infos: r.validation.infos, passed: r.validation.passed, total: r.validation.total }
        : null,
      log: logs.slice(-60),
    };
  } finally {
    invalidateCache(); // every table was reloaded
  }
})));

module.exports = router;