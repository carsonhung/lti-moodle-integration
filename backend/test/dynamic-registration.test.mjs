import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test, { after, before, beforeEach } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

// Runs the real initLti + ltijs against an in-memory database and a stand-in LMS
// that answers like Moodle's openid-configuration.php / openid-registration.php.

const require = createRequire(import.meta.url);
const express = require('express');
const { createLtiAdminRouter, getLtiProvider, initLti, setLtiLogger } = require('../dist/index.js');
const { createDynamicRegistrationHandler, normalizeAllowedOrigins } = require('../dist/dynamicRegistration.js');

const TOOL_CLAIM = 'https://purl.imsglobal.org/spec/lti-tool-configuration';
const TOKEN = 'admin-issued-token';

function memoryDb() {
  const data = {};
  const rows = (name) => (data[name] ??= []);
  const matches = (row, query = {}) => Object.entries(query).every(([k, v]) => row[k] === v);
  return {
    data,
    async setup() {},
    async Get(_key, name, query) {
      const found = rows(name).filter((row) => matches(row, query));
      return found.length ? structuredClone(found) : false;
    },
    async Insert(_key, name, item, index) {
      rows(name).push({ ...index, ...item });
    },
    async Replace(_key, name, query, item, index) {
      await this.Delete(name, query);
      rows(name).push({ ...index, ...item });
    },
    async Modify(_key, name, query, change) {
      rows(name)
        .filter((row) => matches(row, query))
        .forEach((row) => Object.assign(row, change));
    },
    async Delete(name, query) {
      data[name] = rows(name).filter((row) => !matches(row, query));
    },
  };
}

const listen = (app) =>
  new Promise((done) => {
    const server = createServer(app).listen(0, '127.0.0.1', () =>
      done({ server, origin: `http://127.0.0.1:${server.address().port}` })
    );
  });

const db = memoryDb();
const logs = [];
let lms;
let otherLms;
let keys;
let tool;
let requests;
let configuration;
let clientId;
let configQuery;

before(async () => {
  const log = (...args) => logs.push(JSON.stringify(args));
  setLtiLogger({ info: log, warn: log, error: log });

  // The LMS's own key, and the key of someone who can only put files on its origin.
  keys = {};
  for (const name of ['certs', 'uploads']) {
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    keys[name] = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: name, alg: 'RS256', use: 'sig' } };
  }

  const lmsApp = express();
  lmsApp.use(express.json());
  lmsApp.get('/config', (_req, res) => res.json(configuration));
  lmsApp.get('/my%20site/config.php', (req, res) => {
    configQuery = req.query;
    res.json(configuration);
  });
  lmsApp.get('/certs', (_req, res) => res.json({ keys: [keys.certs.jwk] }));
  lmsApp.get('/uploads/certs', (_req, res) => res.json({ keys: [keys.uploads.jwk] }));
  lmsApp.get('/moved', (_req, res) => res.redirect('/config'));
  lmsApp.get('/broken', (_req, res) => res.send('<html>'));
  lmsApp.post('/register', (req, res) => {
    requests.push(req.body);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.status(401).send('bad token');
    return res.json({ ...req.body, client_id: clientId });
  });
  lms = await listen(lmsApp);
  otherLms = await listen(lmsApp);

  process.env.LTI_ENABLED = 'true';
  const app = express();
  await initLti(
    app,
    {
      customFieldPrefix: 'app',
      upsertUser: async () => ({ id: 'u' }),
      generateJwt: () => ({ token: 't', expiresIn: 60 }),
      resolveEffectiveTenant: () => undefined,
    },
    {
      encryptionKey: 'k'.repeat(32),
      dbPlugin: db,
      mountPath: '/api/lti',
      connectMode: 'login-only',
      toolBaseUrl: 'https://tool.example',
      agsEnabled: true,
      dynamicRegistration: {
        toolName: 'Demo Tool',
        allowedOrigins: [`${lms.origin}/some/path`, otherLms.origin],
        customParameters: { staff_id: '$Person.sourcedId' },
      },
    }
  );
  app.use('/admin', express.json(), createLtiAdminRouter({ adminMiddleware: [] }));
  tool = await listen(app);
});

after(() => {
  for (const { server } of [lms, otherLms, tool]) {
    server.close();
    server.closeAllConnections();
  }
});

beforeEach(() => {
  requests = [];
  clientId = 'client-1';
  for (const key of Object.keys(db.data)) db.data[key] = [];
  configuration = {
    issuer: lms.origin,
    authorization_endpoint: `${lms.origin}/auth`,
    token_endpoint: `${lms.origin}/token`,
    jwks_uri: `${lms.origin}/certs`,
    registration_endpoint: `${lms.origin}/register`,
    'https://purl.imsglobal.org/spec/lti-platform-configuration': { product_family_code: 'moodle' },
  };
});

const register = (config = `${lms.origin}/config`, token = TOKEN) =>
  fetch(
    `${tool.origin}/api/lti/register?${new URLSearchParams({
      openid_configuration: config,
      registration_token: token,
    })}`
  );

const login = () =>
  fetch(
    `${tool.origin}/api/lti/login?${new URLSearchParams({
      iss: lms.origin,
      client_id: clientId,
      login_hint: '1',
      target_link_uri: 'https://tool.example/api/lti/launch',
    })}`,
    { redirect: 'manual' }
  );

test('registers the tool with the details Moodle requires', async () => {
  const response = await register();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');

  const [sent] = requests;
  assert.equal(sent.client_name, 'Demo Tool');
  assert.equal(sent.initiate_login_uri, 'https://tool.example/api/lti/login');
  assert.equal(sent.jwks_uri, 'https://tool.example/api/lti/keys');
  assert.deepEqual(sent.redirect_uris, ['https://tool.example/api/lti/launch']);
  assert.deepEqual(sent.response_types, ['id_token']);
  assert.equal(sent.token_endpoint_auth_method, 'private_key_jwt');
  assert.match(sent.scope, /lti-ags\/scope\/score/);
  assert.equal(sent[TOOL_CLAIM].domain, 'tool.example');
  assert.ok(sent[TOOL_CLAIM].claims.includes('email'));
  assert.deepEqual(sent[TOOL_CLAIM].custom_parameters, { staff_id: '$Person.sourcedId' });
  // login-only: no content picker.
  assert.deepEqual(sent[TOOL_CLAIM].messages, [{ type: 'LtiResourceLinkRequest' }]);

  const [saved] = db.data.platform;
  assert.equal(saved.platformUrl, lms.origin);
  assert.equal(saved.clientId, 'client-1');
  assert.equal(saved.authEndpoint, `${lms.origin}/auth`);
  assert.deepEqual(saved.authConfig, { method: 'JWK_SET', key: `${lms.origin}/certs` });
});

test('a new platform cannot launch until an app admin activates it', async () => {
  assert.match(await (await register()).text(), /once an administrator/);
  assert.equal((await login()).status, 401);

  const { platforms } = await (await fetch(`${tool.origin}/admin/platforms`)).json();
  assert.equal(platforms[0].active, false);
  const activated = await fetch(`${tool.origin}/admin/platforms`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platformId: platforms[0].platformId, active: true }),
  });
  assert.equal(activated.status, 200);

  const launched = await login();
  assert.equal(launched.status, 302);
  assert.ok(launched.headers.get('location').startsWith(`${lms.origin}/auth?`));
});

const activate = async () => {
  db.data.platformStatus[0].active = true;
};

/** A complete launch whose token is signed with the named key. */
async function launch(keyName) {
  const started = await login();
  assert.equal(started.status, 302);
  const query = new URL(started.headers.get('location')).searchParams;
  const claim = (name) => `https://purl.imsglobal.org/spec/lti/claim/${name}`;
  const idToken = await new SignJWT({
    nonce: query.get('nonce'),
    email: 'principal@example.com',
    [claim('message_type')]: 'LtiResourceLinkRequest',
    [claim('version')]: '1.3.0',
    [claim('deployment_id')]: '1',
    [claim('target_link_uri')]: 'https://tool.example/api/lti/launch',
    [claim('resource_link')]: { id: '1' },
    [claim('roles')]: [],
  })
    .setProtectedHeader({ alg: 'RS256', kid: keyName })
    .setIssuer(lms.origin)
    .setAudience(clientId)
    .setSubject('1')
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(keys[keyName].privateKey);
  return fetch(`${tool.origin}/api/lti/launch`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: started.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') },
    body: new URLSearchParams({ id_token: idToken, state: query.get('state') }),
  });
}

test('registering again cannot replace the keys of a trusted platform', async () => {
  await register();
  await activate();
  assert.equal((await launch('certs')).status, 302);
  assert.equal((await launch('uploads')).status, 401);

  configuration.jwks_uri = `${lms.origin}/uploads/certs`;
  const again = await register();
  assert.equal((await launch('uploads')).status, 401, 'a forged launch was accepted');
  assert.equal((await launch('certs')).status, 302);
  assert.equal(again.status, 409);
  assert.match(await again.text(), /already registered with other details/);
});

test('registering again with any other address changes nothing', async () => {
  await register();
  await activate();
  const before = structuredClone(db.data);
  for (const field of [
    'authorization_endpoint',
    'token_endpoint',
    'jwks_uri',
    'authorization_server',
  ]) {
    const original = configuration[field];
    configuration[field] = `${lms.origin}/uploads/x`;
    assert.equal((await register()).status, 409, field);
    assert.deepEqual(db.data, before, field);
    if (original) configuration[field] = original;
    else delete configuration[field];
  }
});

test('registering again with the same addresses keeps the platform, its status and name', async () => {
  await register();
  db.data.platform[0].platformName = 'HQ Moodle';
  assert.match(await (await register()).text(), /Registration received/);
  await activate();
  const before = structuredClone(db.data);
  assert.match(await (await register()).text(), /Registration complete/);
  assert.deepEqual(db.data, before);
});

test('one allowed LMS cannot register as another', async () => {
  const fields = [
    'issuer',
    'authorization_endpoint',
    'token_endpoint',
    'jwks_uri',
    'registration_endpoint',
  ];
  for (const field of fields) {
    const original = configuration[field];
    configuration[field] = original.replace(lms.origin, otherLms.origin);
    assert.equal((await register()).status, 403, field);
    configuration[field] = original;
  }
  assert.equal((await register(`${otherLms.origin}/config`)).status, 403);
  configuration.authorization_server = `${otherLms.origin}/token`;
  assert.equal((await register()).status, 403, 'authorization_server');
  delete configuration.authorization_server;
  assert.equal(requests.length, 0);
  assert.deepEqual(db.data.platform, []);

  // Each LMS can still register as itself.
  assert.equal((await register()).status, 200);
  for (const field of fields) {
    configuration[field] = configuration[field].replace(lms.origin, otherLms.origin);
  }
  assert.equal((await register(`${otherLms.origin}/config`)).status, 200);
  assert.equal(db.data.platform.length, 2);
});

test('a configuration address outside the allowed origins is never fetched', async () => {
  let hits = 0;
  const other = await listen((_req, res) => {
    hits++;
    res.end('{}');
  });
  try {
    for (const url of [
      `${other.origin}/config`,
      `${lms.origin}@${new URL(other.origin).host}/config`,
      'file:///etc/passwd',
    ]) {
      assert.equal((await register(url)).status, 403, url);
    }
    assert.equal((await register('not a url')).status, 400);
    assert.equal(hits, 0);
    assert.deepEqual(db.data.platform, []);
  } finally {
    other.server.close();
    other.server.closeAllConnections();
  }
});

test('the configuration address keeps its path and query', async () => {
  const url = `${lms.origin}/my%20site/config.php?id=a%26b&next=%2Fx`;
  assert.equal((await register(url)).status, 200);
  assert.deepEqual({ ...configQuery }, { id: 'a&b', next: '/x' });
  assert.equal((await register(`${lms.origin}/%E0%A4%A`)).status, 400);
});

test('every address in the configuration must be on an allowed origin', async () => {
  for (const field of [
    'issuer',
    'authorization_endpoint',
    'token_endpoint',
    'jwks_uri',
    'registration_endpoint',
  ]) {
    const original = configuration[field];
    configuration[field] = 'https://evil.example/x';
    assert.equal((await register()).status, 403, field);
    delete configuration[field];
    assert.equal((await register()).status, 400, field);
    configuration[field] = original;
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(db.data.platform, []);
});

test('redirects, unreadable answers, bad tokens and missing client ids save nothing', async () => {
  assert.equal((await register(`${lms.origin}/moved`)).status, 502);
  assert.equal((await register(`${lms.origin}/broken`)).status, 502);
  const refused = await register(undefined, 'wrong-token');
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /HTTP 401/);
  clientId = '';
  assert.equal((await register()).status, 502);
  assert.deepEqual(db.data.platform, []);
  assert.ok(!logs.join('\n').includes('wrong-token'));
});

test('a platform whose status cannot be stored is removed again', async () => {
  const replace = db.Replace;
  db.Replace = function (key, name, ...rest) {
    if (name === 'platformStatus') throw new Error('db down');
    return replace.call(this, key, name, ...rest);
  };
  try {
    const response = await register();
    assert.equal(response.status, 500);
    assert.ok(!(await response.text()).includes('db down'));
    assert.deepEqual(db.data.platform, []);
  } finally {
    db.Replace = replace;
  }
});

test('allowed origins are normalised and grouped, and invalid entries dropped', () => {
  assert.deepEqual(
    normalizeAllowedOrigins([' https://Moodle.Example/path ', 'https://moodle.example', '', '*', 'ftp://x']),
    [['https://moodle.example']]
  );
  assert.deepEqual(
    normalizeAllowedOrigins(['https://a.example + https://b.example/x+*', ['https://c.example', 'https://d.example'], []]),
    [
      ['https://a.example', 'https://b.example'],
      ['https://c.example', 'https://d.example'],
    ]
  );
  assert.deepEqual(normalizeAllowedOrigins(undefined), []);
});

/** Call the handler directly, for options the shared tool does not use. */
async function registerDirectly(allowed, options = {}) {
  const handler = createDynamicRegistrationHandler(
    {
      toolName: 'Picker',
      getProvider: getLtiProvider,
      getMountUrl: () => 'https://tool.example/lti',
      appRoute: '/launch',
      loginRoute: '/login',
      keysetRoute: '/keys',
      deepLinking: true,
      agsEnabled: false,
      ...options,
    },
    allowed
  );
  const res = {
    setHeader() {},
    status(code) {
      this.code = code;
      return this;
    },
    send(body) {
      this.body = body;
    },
  };
  await handler(
    { query: { openid_configuration: `${lms.origin}/config`, registration_token: TOKEN } },
    res
  );
  return res;
}

test('an LMS that uses several origins can register when they are grouped', async () => {
  configuration.jwks_uri = `${otherLms.origin}/certs`;
  configuration.token_endpoint = `${otherLms.origin}/token`;
  const together = [lms.origin, otherLms.origin];
  assert.equal((await registerDirectly([[lms.origin], [otherLms.origin]])).code, 403);
  assert.equal((await registerDirectly([together])).code, 200);
  // Listing an origin on its own as well does not get in the way.
  assert.equal((await registerDirectly([[lms.origin], together])).code, 200);
  assert.equal(db.data.platform[0].authConfig.key, `${otherLms.origin}/certs`);
});

test('deep linking and grade scopes follow the configuration, and auto-activation is opt-in', async () => {
  const res = await registerDirectly([[lms.origin]], { autoActivate: true });
  assert.equal(res.code, 200);
  assert.match(res.body, /Registration complete/);
  assert.equal(requests[0].scope, '');
  assert.deepEqual(requests[0][TOOL_CLAIM].messages[1], {
    type: 'LtiDeepLinkingRequest',
    target_link_uri: 'https://tool.example/lti/launch',
  });
  assert.equal((await login()).status, 302);
});

test('auto-activation does not cover a known LMS with other addresses', async () => {
  const auto = () => registerDirectly([[lms.origin]], { autoActivate: true });
  await auto();
  // The LMS admin deleted the tool and added it again.
  clientId = 'client-2';
  assert.match((await auto()).body, /Registration complete/);

  clientId = 'client-3';
  configuration.jwks_uri = `${lms.origin}/uploads/certs`;
  assert.match((await auto()).body, /Registration received/);
  assert.equal((await login()).status, 401);

  // An LMS that an app admin switched off stays off.
  configuration.jwks_uri = `${lms.origin}/certs`;
  for (const status of db.data.platformStatus) status.active = false;
  clientId = 'client-4';
  assert.match((await auto()).body, /Registration received/);
});

test('auto-activation does not cover another issuer address on the site of a known LMS', async () => {
  const auto = () => registerDirectly([[lms.origin, otherLms.origin]], { autoActivate: true });
  await auto();
  configuration.jwks_uri = `${lms.origin}/uploads/certs`;
  for (const issuer of [`${lms.origin}/`, `${lms.origin}/uploads`, `${lms.origin}/?x`, otherLms.origin]) {
    clientId = `client-${issuer}`;
    configuration.issuer = issuer;
    assert.match((await auto()).body, /Registration received/, issuer);
    const query = new URLSearchParams({
      iss: issuer,
      client_id: clientId,
      login_hint: '1',
      target_link_uri: 'https://tool.example/api/lti/launch',
    });
    const started = await fetch(`${tool.origin}/api/lti/login?${query}`, { redirect: 'manual' });
    assert.equal(started.status, 401, issuer);
  }
});

test('an LMS cannot name an LMS that was added by hand as its token audience', async () => {
  const provider = getLtiProvider();
  const addByHand = (url, authorizationServer) =>
    provider.registerPlatform(
      {
        url,
        name: 'Added by hand',
        clientId: 'by-hand',
        authenticationEndpoint: `${url}/auth`,
        accesstokenEndpoint: `${url}/token`,
        authorizationServer,
        authConfig: { method: 'JWK_SET', key: `${url}/certs` },
      },
      provider.getPlatform.bind(provider),
      undefined,
      provider.Database
    );
  await addByHand('https://by-hand.example');
  await addByHand('https://by-name.example', 'urn:token-audience');

  for (const audience of ['https://by-hand.example/token', 'https://by-hand.example', 'urn:token-audience']) {
    configuration.authorization_server = audience;
    assert.equal((await register()).status, 403, audience);
  }
  assert.equal(requests.length, 0);
  assert.equal(db.data.platform.length, 2);

  // An audience that belongs to no other LMS is fine, also when registering again.
  configuration.authorization_server = 'https://tokens.example/audience';
  assert.equal((await register()).status, 200);
  assert.equal((await register()).status, 200);
  assert.equal(db.data.platform.length, 3);
});
