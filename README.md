# LATAM_Market_Intelligence

Geo DB Colombia (Node 20, Express, MySQL). La documentación de datos y fuentes está en `README_LATAM.md`.

## Pruebas y CI

| Comando | Qué hace | Necesita |
|---|---|---|
| `npm run lint` | ESLint sobre `server.js`, `db/`, `lib/`, `routes/` y `test/` | Dependencias de desarrollo |
| `npm test` | Pruebas unitarias (`node --test`), sin base de datos | Dependencias de desarrollo |
| `npm run test:smoke` | Prueba de humo de solo lectura contra un servicio en marcha | `SMOKE_BASE_URL` |
| `npm run check` | `lint` y `test` seguidos | Dependencias de desarrollo |

- En la terminal de think4ever `NODE_ENV=production` hace que npm omita las dependencias de desarrollo. Para instalarlas: `npm install --include=dev`.
- Prueba de humo desde esa terminal: `SMOKE_BASE_URL=http://127.0.0.1:45051 npm run test:smoke`. Nunca envía el token de administrador, así que no carga ni valida nada.
- Las pruebas unitarias reemplazan `db/pool.js` y los módulos que leen la base con dobles (`test/helpers/stub.js`), así que corren en cualquier máquina.
- `.github/workflows/ci.yml` ejecuta `npm ci`, `npm run lint` y `npm test` con Node 20 y 22 en cada push a `main` y en cada pull request, cuando el código está en GitHub.
- No se revisan con ESLint el código del navegador (`public/`) ni los scripts de construcción de datos (`scripts/`, `.deck-build/`).
