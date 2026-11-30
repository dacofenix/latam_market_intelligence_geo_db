'use strict';
// Security headers and rate limits (hardening SEC-05 / SEC-06).
// - securityHeaders(): helmet with a CSP that only allows the origins the SPA really uses
//   (public/index.html and the OpenStreetMap tiles in public/js/map_view.js).
// - apiLimiter: per-IP limit on /api/* and /v1/* (env RATE_LIMIT_PER_MIN, default 300/min).
// - adminLimiter: strict limit on POST /v1/load and /v1/validate, counted before the token
//   check so guessing ADMIN_API_TOKEN is slow too (env ADMIN_RATE_LIMIT_PER_15MIN, default 10).
// Limits are kept in memory: one count per process.
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

const positive = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const CDN_SCRIPTS = ['https://cdn.jsdelivr.net', 'https://unpkg.com'];
const CDN_STYLES = ['https://cdn.jsdelivr.net', 'https://unpkg.com', 'https://cdnjs.cloudflare.com', 'https://fonts.googleapis.com'];
const FONT_HOSTS = ['https://cdnjs.cloudflare.com', 'https://fonts.gstatic.com'];
const TILE_HOSTS = ['https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org'];

// Who may embed the app in a frame. Default: same origin only. If the think4ever preview
// shows the app inside a frame from another origin, list that origin in CSP_FRAME_ANCESTORS
// (space separated); X-Frame-Options is then left out so it cannot contradict the CSP.
function frameAncestors() {
  const v = String(process.env.CSP_FRAME_ANCESTORS || '').trim();
  return v ? v.split(/\s+/) : null;
}

function securityHeaders() {
  const ancestors = frameAncestors();
  return helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", ...CDN_SCRIPTS],
        // The menu and the page fragments navigate with onclick="load_page('…')" (design
        // contract of the concept), so inline event handlers stay allowed; <script> does not.
        scriptSrcAttr: ["'unsafe-inline'"],
        // style="" attributes are used by page renderers; data: is the empty #page-css link.
        styleSrc: ["'self'", "'unsafe-inline'", 'data:', ...CDN_STYLES],
        fontSrc: ["'self'", 'data:', ...FONT_HOSTS],
        // data: = Bootstrap's inline SVG icons; unpkg = Leaflet's control and marker images.
        imgSrc: ["'self'", 'data:', 'blob:', 'https://unpkg.com', ...TILE_HOSTS],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ancestors || ["'self'"],
        // Left out on purpose: it would break the app when opened over plain http.
        upgradeInsecureRequests: null,
      },
    },
    // No includeSubDomains: the app may be served from a host shared with other apps.
    strictTransportSecurity: { maxAge: 15552000, includeSubDomains: false },
    // OpenStreetMap's tile policy requires a Referer; helmet's default (no-referrer) drops it.
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    xFrameOptions: ancestors ? false : { action: 'sameorigin' },
  });
}

// 429 as JSON, in the same shape as every other API error.
const jsonHandler = (message) => (req, res, next, options) => res.status(options.statusCode).json({ error: message });

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: positive(process.env.RATE_LIMIT_PER_MIN, 300),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  // The platform's health probe must never be throttled.
  skip: (req) => req.originalUrl.startsWith('/api/health'),
  handler: jsonHandler('Demasiadas peticiones. Espere un minuto y vuelva a intentarlo.'),
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: positive(process.env.ADMIN_RATE_LIMIT_PER_15MIN, 10),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: jsonHandler('Demasiados intentos de carga o validación. Espere 15 minutos y vuelva a intentarlo.'),
});

// How many reverse proxies sit in front of the app (think4ever's /run/<projectId> proxy = 1),
// so req.ip — and therefore the rate-limit key — is the visitor's address, not the proxy's.
function trustProxySetting() {
  const v = String(process.env.TRUST_PROXY ?? '1').trim();
  if (v === 'false' || v === '0') return false;
  return /^\d+$/.test(v) ? Number(v) : v;
}

module.exports = { securityHeaders, apiLimiter, adminLimiter, trustProxySetting };
