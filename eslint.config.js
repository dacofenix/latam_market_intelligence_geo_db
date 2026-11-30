'use strict';
// ESLint (flat config). `npm run lint` checks the server code (server.js, db/, lib/, routes/)
// and the tests. Not linted: the browser code in public/ and the one-off data build and
// audit scripts in scripts/ and .deck-build/.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      'node_modules/**', 'public/**', 'scripts/**', '.deck-build/**',
      'data/**', 'docs/**', 'thinkdocuments/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
];
