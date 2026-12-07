// `node --test tests/acceptance/` (the workflow's check command) hands this folder to Node as one test file,
// and Node resolves a folder to its index.js. This entry loads every acceptance test file in the folder, so the
// folder form runs them all. Running one file directly, for example `node --test tests/acceptance/ac-001-1.test.mjs`,
// works as well.
'use strict';
const { readdirSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

for (const name of readdirSync(__dirname).filter((file) => file.endsWith('.test.mjs')).sort()) {
  import(pathToFileURL(path.join(__dirname, name)).href).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
