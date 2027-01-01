import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Runs the shipped Vue and React launch screens with stubbed framework modules,
// so the repo does not need either framework installed.

const here = dirname(fileURLToPath(import.meta.url));
const source = (path) => readFileSync(resolve(here, '../../frontend/src', path), 'utf8');

function load(code, fileName, modules, globals = {}) {
  const { outputText } = ts.transpileModule(code, {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const exports = {};
  const require = (id) => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  };
  new Function('exports', 'require', ...Object.keys(globals), outputText)(
    exports,
    require,
    ...Object.values(globals)
  );
  return exports;
}

function createEnv(respond) {
  const requests = [];
  const axios = {
    defaults: { headers: { common: {} } },
    get: async (url, config) => {
      requests.push({ url, params: config.params });
      return { data: { success: true, token: 't', expiresIn: 60, ...respond() } };
    },
  };
  const axiosModule = { __esModule: true, default: axios };
  const localStorage = { setItem() {}, removeItem() {} };
  return {
    requests,
    axiosModule,
    localStorage,
    api: load(source('api.ts'), 'api.ts', { axios: axiosModule }),
  };
}

const settle = () => new Promise((done) => setTimeout(done, 5));

// `profileRoles` stands in for the host filling in the loadProfile() hook.
const withProfile = (code, roles) => {
  const next = code.replace('  return null;\n', `  return { roles: ${JSON.stringify(roles)} };\n`);
  assert.notEqual(next, code);
  return next;
};

async function launchReact(query, respond, profileRoles) {
  const env = createEnv(respond);
  const result = { requests: env.requests };
  const code = withProfile(source('react/LtiLaunch.tsx').replace(/\r\n/g, '\n'), profileRoles);
  const states = [];
  const { LtiLaunch } = load(
    code,
    'LtiLaunch.tsx',
    {
      react: {
        useEffect: (run) => run(),
        useRef: (current) => ({ current }),
        useState: (initial) => {
          const index = states.push(initial) - 1;
          return [initial, (value) => (states[index] = value)];
        },
      },
      'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
      'react-router-dom': {
        useSearchParams: () => [new URLSearchParams(query)],
        useNavigate: () => (to) => (result.path = to),
      },
      axios: env.axiosModule,
      '../api': env.api,
    },
    { localStorage: env.localStorage }
  );
  LtiLaunch();
  await settle();
  return { ...result, error: states[1] };
}

// Vue routes are named; map the defaults onto the React paths to compare.
const VUE_PATHS = { StudentTopic: '/student/topic/', TeacherTopic: '/teacher/topic/' };

async function launchVue(query, respond, profileRoles) {
  const env = createEnv(respond);
  const result = { requests: env.requests };
  const sfc = source('views/LtiLaunchView.vue').replace(/\r\n/g, '\n');
  const script = /<script setup lang="ts">\n([\s\S]*?)<\/script>/.exec(sfc)[1];
  const refs = [];
  let mounted;
  load(
    withProfile(script, profileRoles),
    'LtiLaunchView.ts',
    {
      vue: {
        ref: (value) => refs[refs.push({ value }) - 1],
        onMounted: (run) => (mounted = run),
      },
      'vue-router': {
        useRoute: () => ({ query }),
        useRouter: () => ({
          replace: async (to) => {
            result.path =
              typeof to === 'string'
                ? to
                : `${VUE_PATHS[to.name]}${to.params.agentId}?${new URLSearchParams(to.query)}`;
          },
        }),
      },
      axios: env.axiosModule,
      '../api': env.api,
    },
    { localStorage: env.localStorage }
  );
  await mounted();
  return { ...result, error: refs[1].value };
}

for (const [name, launch] of [
  ['Vue', launchVue],
  ['React', launchReact],
]) {
  test(`${name} launch screen keeps role routing and the plain request by default`, async () => {
    const r = await launch({ ltik: 'k', agentId: 'a1', lti: '1' }, () => ({}), ['teacher']);
    assert.deepEqual(r.requests, [{ url: '/api/v1/lti/session', params: { ltik: 'k' } }]);
    assert.equal(r.path, '/teacher/topic/a1?lti=1');
    assert.equal(r.error, null);
  });

  test(`${name} launch screen opens the target chosen by the backend`, async () => {
    const target = '/courses/7?tab=quiz#q2';
    const r = await launch({ ltik: 'k', agentId: 'a1' }, () => ({ target }), ['student']);
    assert.equal(r.path, target);
  });

  test(`${name} launch screen uses the target on LTI 1.1 launches`, async () => {
    const r = await launch({ ticket: 'x', preview: 'student' }, () => ({ target: '/home' }), []);
    assert.deepEqual(r.requests, [{ url: '/api/v1/lti/legacy/session', params: { ticket: 'x' } }]);
    assert.equal(r.path, '/home');
  });

  test(`${name} launch screen ignores a target outside the app`, async () => {
    for (const target of ['https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example']) {
      const r = await launch({ ltik: 'k', agentId: 'a1', lti: '1' }, () => ({ target }), ['student']);
      assert.equal(r.path, '/student/topic/a1?lti=1');
    }
  });

  test(`${name} launch screen requests a preview and routes the teacher as a student`, async () => {
    const r = await launch(
      { ltik: 'k', agentId: 'a1', preview: 'student' },
      () => ({ previewRole: 'student' }),
      ['teacher', 'admin']
    );
    assert.deepEqual(r.requests[0].params, { ltik: 'k', preview: 'student' });
    assert.equal(r.path, '/student/topic/a1?preview=student');
  });

  test(`${name} launch screen does not claim a preview the backend did not grant`, async () => {
    const r = await launch({ ltik: 'k', agentId: 'a1', lti: '1', preview: 'student' }, () => ({}), [
      'teacher',
    ]);
    assert.equal(r.path, '/teacher/topic/a1?lti=1');
  });

  test(`${name} launch screen shows the backend's reason when a launch is refused`, async () => {
    const r = await launch(
      { ltik: 'k', preview: 'student' },
      () => {
        throw Object.assign(new Error('Request failed with status code 400'), {
          response: { data: { message: 'Student preview requires a tenant-scoped LTI binding.' } },
        });
      },
      []
    );
    assert.equal(r.path, undefined);
    assert.equal(r.error, 'Student preview requires a tenant-scoped LTI binding.');
  });
}
