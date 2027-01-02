/** Signatures sent to a platform URL that has a query string, checked as the platform would. */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';

import { buildSignedContentItemReturn } from '../dist/legacy/contentItem.js';
import { replaceResult, readResult } from '../dist/legacy/outcomes.js';
import { signOAuth1 } from '../dist/legacy/oauth1.js';

const credentials = { consumerKey: 'key', consumerSecret: 'secret' };

// Independent RFC 5849 check, so the tests do not rely on the package's own.
const enc = (s) =>
  encodeURIComponent(s).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function expectedSignature(url, params) {
  const { origin, pathname, searchParams } = new URL(url);
  const normalized = [...Object.entries(params), ...searchParams]
    .filter(([k]) => k !== 'oauth_signature')
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map((p) => p.join('='))
    .join('&');
  const base = ['POST', enc(origin + pathname), enc(normalized)].join('&');
  return crypto.createHmac('sha1', 'secret&').update(base).digest('base64');
}

const unescapeHtml = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('the Content-Item return signs the query and leaves it in the URL', () => {
  for (const returnUrl of [
    'https://lms.example/mod/lti/contentitem_return.php?course=2&id=3&sesskey=aB1',
    'https://lms.example/return?unit=8&unit=7&q=a+b%26c%2Bd&flag',
    'https://lms.example/return',
  ]) {
    const html = buildSignedContentItemReturn({ returnUrl, data: 'opaque', contentItemsJson: '{"a":"b"}', ...credentials });
    const fields = Object.fromEntries(
      [...html.matchAll(/name="([^"]*)" value="([^"]*)"/g)].map((m) => [unescapeHtml(m[1]), unescapeHtml(m[2])])
    );
    assert.equal(unescapeHtml(/action="([^"]*)"/.exec(html)[1]), returnUrl);
    assert.equal(fields.oauth_signature, expectedSignature(returnUrl, fields), returnUrl);
    for (const name of ['course', 'id', 'sesskey', 'unit', 'q', 'flag']) assert.ok(!(name in fields), name);
  }
});

test('Basic Outcomes requests sign the query of the service URL', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    req.resume().on('end', () => res.end('<imsx_codeMajor>success</imsx_codeMajor>'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/outcomes?tenant=5&tenant=4&q=a+b', '/outcomes']) {
      const target = { serviceUrl: origin + path, sourcedId: 's', ...credentials };
      assert.equal((await replaceResult(target, 0.5)).success, true);
      await readResult(target);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(seen.length, 4);
  for (const { url, authorization } of seen) {
    const params = Object.fromEntries(
      [...authorization.matchAll(/(oauth_\w+)="([^"]*)"/g)].map((m) => [m[1], decodeURIComponent(m[2])])
    );
    assert.equal(params.oauth_signature, expectedSignature(origin + url, params), url);
  }
});

test('the public signOAuth1 still signs only the params it is given', () => {
  const sign = (url) =>
    signOAuth1({ method: 'POST', url, ...credentials, nowSeconds: 1, nonce: 'n' }).oauthParams.oauth_signature;
  assert.equal(sign('https://lms.example/x?a=1'), sign('https://lms.example/x'));
});
