'use strict';
// lib/security.js: security headers (helmet), rate limits and the trust proxy setting.
const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { load } = require('./helpers/stub');

const ENV_KEYS = ['CSP_FRAME_ANCESTORS', 'TRUST_PROXY', 'RATE_LIMIT_PER_MIN', 'ADMIN_RATE_LIMIT_PER_15MIN'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function withApp(setup, fn) {
  const app = express();
  setup(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('securityHeaders', () => {
  test('CSP limitada a los orígenes que usa la app y marco solo del mismo origen', async () => {
    delete process.env.CSP_FRAME_ANCESTORS;
    const { securityHeaders } = load('lib/security.js');
    await withApp((app) => { app.use(securityHeaders()); app.get('/', (req, res) => res.send('ok')); }, async (base) => {
      const res = await fetch(base + '/');
      const csp = res.headers.get('content-security-policy');
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self' https:\/\/cdn\.jsdelivr\.net https:\/\/unpkg\.com/);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'self'/);
      assert.doesNotMatch(csp, /upgrade-insecure-requests/);
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=15552000');
    });
  });

  test('con CSP_FRAME_ANCESTORS: frame-ancestors lo incluye y no se envía X-Frame-Options', async () => {
    process.env.CSP_FRAME_ANCESTORS = "'self'  https://portal.example.com";
    const { securityHeaders } = load('lib/security.js');
    await withApp((app) => { app.use(securityHeaders()); app.get('/', (req, res) => res.send('ok')); }, async (base) => {
      const res = await fetch(base + '/');
      assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/portal\.example\.com/);
      assert.equal(res.headers.get('x-frame-options'), null);
    });
  });
});

describe('trustProxySetting', () => {
  for (const [value, expected] of [[undefined, 1], ['0', false], ['false', false], [' 2 ', 2], ['loopback', 'loopback']]) {
    test(`TRUST_PROXY=${value === undefined ? '(sin definir)' : JSON.stringify(value)} → ${JSON.stringify(expected)}`, () => {
      if (value === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = value;
      assert.equal(load('lib/security.js').trustProxySetting(), expected);
    });
  }
});

describe('límites de peticiones', () => {
  test('adminLimiter: pasado el límite responde 429 en JSON', async () => {
    process.env.ADMIN_RATE_LIMIT_PER_15MIN = '2';
    const { adminLimiter } = load('lib/security.js');
    await withApp((app) => app.post('/v1/validate', adminLimiter, (req, res) => res.json({ ok: true })), async (base) => {
      const statuses = [];
      let last;
      for (let i = 0; i < 3; i++) {
        last = await fetch(base + '/v1/validate', { method: 'POST' });
        statuses.push(last.status);
      }
      assert.deepEqual(statuses, [200, 200, 429]);
      assert.match((await last.json()).error, /Demasiados intentos de carga o validación/);
    });
  });

  test('apiLimiter: limita la API pero nunca /api/health', async () => {
    process.env.RATE_LIMIT_PER_MIN = '1';
    const { apiLimiter } = load('lib/security.js');
    await withApp((app) => {
      app.use(['/api', '/v1'], apiLimiter);
      app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
      app.get('/api/map/departments', (req, res) => res.json({ ok: true }));
    }, async (base) => {
      const first = await fetch(base + '/api/map/departments');
      const second = await fetch(base + '/api/map/departments');
      assert.deepEqual([first.status, second.status], [200, 429]);
      assert.match((await second.json()).error, /Demasiadas peticiones/);
      for (let i = 0; i < 3; i++) assert.equal((await fetch(base + '/api/health')).status, 200);
    });
  });
});
