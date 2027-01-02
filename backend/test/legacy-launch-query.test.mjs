/** LTI 1.1 launches whose URL has a query string, over HTTP against the compiled router. */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';

import { createLti11Router } from '../dist/legacy/lti11.js';
import { createInMemoryNonceStore } from '../dist/legacy/nonceStore.js';

const SECRET = 'consumer-secret';
const PATH = '/api/v1/lti/legacy/launch';
const BASE = 'https://tool.example.com';
const launches = [];
let server;
let origin;

test.before(async () => {
  const app = express();
  app.use('/api/v1/lti/legacy', createLti11Router({
    adapter: {},
    consumerStore: { resolveConsumer: async (key) => (key === 'key' ? { key, secret: SECRET } : null) },
    nonceStore: createInMemoryNonceStore(),
    gradeLinkStore: { saveGradeLink: async () => {} },
    connectMode: 'login-only',
    onNormalizedLaunch: (launch, { res }) => {
      launches.push(launch);
      res.status(200).send('ok');
    },
    mountPath: '/api/v1/lti',
    legacyMountPath: '/legacy',
    launchTicketSecret: 'ticket-secret',
    timestampWindowSeconds: 300,
    toolBaseUrl: BASE,
  }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((resolve) => server.close(resolve)));

// Independent RFC 5849 signer, so the tests do not rely on the package's own.
const enc = (s) =>
  encodeURIComponent(s).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function sign(pairs) {
  const normalized = pairs
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map((p) => p.join('='))
    .join('&');
  const base = ['POST', enc(BASE + PATH), enc(normalized)].join('&');
  return crypto.createHmac('sha1', `${enc(SECRET)}&`).update(base).digest('base64');
}

function body(extra = {}) {
  return {
    lti_message_type: 'basic-lti-launch-request',
    lti_version: 'LTI-1p0',
    resource_link_id: 'rl-1',
    context_id: 'ctx-1',
    user_id: 'u-1',
    roles: 'Learner',
    lis_person_contact_email_primary: 'u1@example.com',
    oauth_consumer_key: 'key',
    oauth_nonce: crypto.randomUUID(),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
    ...extra,
  };
}

/** Sign the body plus `signedQuery`, then post it to a URL with `sentQuery`. */
async function launch({ signedQuery = '', sentQuery = signedQuery, form = body(), sentForm = form }) {
  const oauth_signature = sign([...Object.entries(form), ...new URLSearchParams(signedQuery)]);
  launches.length = 0;
  const res = await fetch(`${origin}${PATH}${sentQuery && `?${sentQuery}`}`, {
    method: 'POST',
    body: new URLSearchParams({ ...sentForm, oauth_signature }),
  });
  await res.text();
  return { status: res.status, launch: launches[0] };
}

test('a launch without a query is accepted, and a changed body is refused', async () => {
  const ok = await launch({});
  assert.equal(ok.status, 200);
  assert.equal(ok.launch.externalId, 'u-1');
  const form = body();
  assert.equal((await launch({ form, sentForm: { ...form, user_id: 'u-2' } })).status, 401);
});

test('a signed query is accepted', async () => {
  for (const signedQuery of ['unit=7', 'unit=7&unit=8', 'unit=8&unit=7', 'q=a+b%26c%2Bd&flag', 'a%5Bb%5D=1']) {
    const r = await launch({ signedQuery });
    assert.equal(r.status, 200, signedQuery);
    assert.equal(r.launch.externalId, 'u-1');
  }
});

test('a changed, added or removed query value is refused', async () => {
  for (const sentQuery of ['unit=8', 'unit=7&unit=8', 'unit=7&x=1', '']) {
    assert.equal((await launch({ signedQuery: 'unit=7', sentQuery })).status, 401, sentQuery);
  }
  assert.equal((await launch({ signedQuery: 'unit=7&unit=8', sentQuery: 'unit=7' })).status, 401);
});

test('a name in both query and body counts twice in the signature', async () => {
  for (const unit of ['7', '9']) {
    const form = body({ unit });
    assert.equal((await launch({ signedQuery: 'unit=7', form })).status, 200);
    assert.equal((await launch({ signedQuery: 'unit=7', sentQuery: 'unit=5', form })).status, 401);
  }
});

test('query parameters repeated in the body and signed once still work', async () => {
  const form = body({ unit: '7', q: 'a b' });
  assert.equal((await launch({ form, sentQuery: 'unit=7&q=a+b' })).status, 200);
  assert.equal((await launch({ form, sentQuery: 'unit=8&q=a+b' })).status, 401);
});

test('a query the consumer left unsigned still works and cannot set launch fields', async () => {
  const r = await launch({ sentQuery: 'unit=7&user_id=victim&roles=Instructor&custom_x=1' });
  assert.equal(r.status, 200);
  assert.equal(r.launch.externalId, 'u-1');
  assert.equal(r.launch.role, 'student');
  assert.deepEqual(r.launch.custom, {});
});

test('launch fields signed in the query are refused', async () => {
  for (const signedQuery of [
    'user_id=victim', 'roles=Instructor', 'lis_person_sourcedid=1', 'context_id=other',
    'custom_id=1', 'oauth_token=x', 'oauth_consumer_key=other', 'user_id=u-1&user_id=victim',
  ]) {
    assert.equal((await launch({ signedQuery })).status, 401, signedQuery);
  }
  assert.equal((await launch({ signedQuery: 'user_id=u-1' })).status, 200);
});

test('signed values cannot be swapped or moved between query and body', async () => {
  const form = body();
  const swapped = await launch({
    form,
    signedQuery: 'user_id=victim&roles=Instructor',
    sentForm: { ...form, user_id: 'victim', roles: 'Instructor' },
    sentQuery: 'user_id=u-1&roles=Learner',
  });
  assert.equal(swapped.status, 401);
  const { roles, ...withoutRoles } = form;
  const moved = await launch({ form, sentForm: withoutRoles, sentQuery: `roles=${roles}` });
  assert.equal(moved.status, 401);
});

test('a launch with a query cannot be replayed', async () => {
  const form = body();
  assert.equal((await launch({ form, signedQuery: 'unit=7' })).status, 200);
  assert.equal((await launch({ form, signedQuery: 'unit=7' })).status, 401);
});
