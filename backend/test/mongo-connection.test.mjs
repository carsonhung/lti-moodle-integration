import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// Runs in a child process: ltijs crashes the process when MongoDB is unreachable.
const START_LTI = `
const { initLti } = require('./dist/index.js');
initLti(
  require('express')(),
  {
    customFieldPrefix: 'app',
    upsertUser: async () => ({ id: 'u' }),
    generateJwt: () => ({ token: 't', expiresIn: 60 }),
    resolveEffectiveTenant: () => undefined,
  },
  {
    encryptionKey: 'k'.repeat(32),
    dbUrl: 'mongodb://127.0.0.1:1/lti?serverSelectionTimeoutMS=200',
    connectMode: 'login-only',
  }
);`;

test('the MongoDB driver accepts the connection options ltijs sends', () => {
  const { stdout, stderr } = spawnSync(process.execPath, ['-e', START_LTI], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, LTI_ENABLED: 'true' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const output = stdout + stderr;
  assert.doesNotMatch(output, /not supported/);
  // Nothing listens on port 1, so getting as far as connecting means they were accepted.
  assert.match(output, /ServerSelectionError/);
});
