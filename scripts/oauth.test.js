// Verification tests for the Level Editor GitHub OAuth contract
// (api/auth.ts, api/callback.ts, and public/admin/config.yml).
// Locks down the invariants behind PRs #39, #41, #42, and #43:
//   - /api/auth omits redirect_uri so GitHub uses the OAuth App callback URL
//   - config.yml base_url and api/callback.ts stay on the canonical www origin
//   - the popup handshake survives unrelated messages, rejects untrusted
//     origins, handles closed/missing openers, and retries pings until echo

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { GET as authGet } from '../api/auth.ts';
import { GET as callbackGet } from '../api/callback.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

function readAdminConfig() {
  const raw = readFileSync(join(repoRoot, 'public/admin/config.yml'), 'utf-8');
  const get = (key) => {
    const match = raw.match(new RegExp(`^\\s*${key}:\\s*([^\\s#]+)`, 'm'));
    assert.ok(match, `Missing "${key}" in public/admin/config.yml`);
    return match[1];
  };
  return {
    baseUrl: get('base_url'),
    authEndpoint: get('auth_endpoint'),
    siteUrl: get('site_url'),
    displayUrl: get('display_url'),
    logoUrl: get('logo_url'),
  };
}

function withEnv(overrides, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

async function withMockFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'Expected inline <script> block in /api/callback handshake HTML');
  return match[1];
}

function runHandshakeScript(html, { opener }) {
  const script = extractInlineScript(html);
  const listeners = [];
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id)) elements.set(id, { id, textContent: '' });
    return elements.get(id);
  };

  let nextTimerId = 1;
  const intervals = new Map();

  const windowObj = {
    opener,
    addEventListener(type, fn, options) {
      if (type !== 'message') return;
      const once = typeof options === 'boolean' ? false : Boolean(options?.once);
      listeners.push({ fn, once });
    },
    removeEventListener(type, fn) {
      if (type !== 'message') return;
      const idx = listeners.findIndex((entry) => entry.fn === fn);
      if (idx !== -1) listeners.splice(idx, 1);
    },
  };

  const sandbox = {
    window: windowObj,
    document: { getElementById: getElement },
    setInterval(fn) {
      const id = nextTimerId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };

  vm.runInNewContext(script, sandbox);

  return {
    statusText: () => getElement('status').textContent,
    logText: () => getElement('log').textContent,
    activeIntervals: () => intervals.size,
    tick() {
      for (const fn of [...intervals.values()]) fn();
    },
    dispatchMessage(data, origin) {
      for (const entry of [...listeners]) {
        if (entry.once) {
          const idx = listeners.indexOf(entry);
          if (idx !== -1) listeners.splice(idx, 1);
        }
        entry.fn({ data, origin });
      }
    },
  };
}

async function getSuccessHandshakeHtml(token = 'gho_test_token') {
  const state = 'state-123';
  const request = new Request(
    `https://www.jorgeherrera.me/api/callback?code=code-abc&state=${state}`,
    { headers: { cookie: `oauth_state=${state}` } },
  );

  const response = await withEnv(
    { OAUTH_GITHUB_CLIENT_ID: 'client-id', OAUTH_GITHUB_CLIENT_SECRET: 'client-secret' },
    () =>
      withMockFetch(
        async () =>
          new Response(JSON.stringify({ access_token: token }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        () => callbackGet(request),
      ),
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('set-cookie') ?? '', /oauth_state=;.*Max-Age=0/);
  return response.text();
}

test('/api/auth redirects to GitHub without redirect_uri and sets a matching CSRF state cookie', () => {
  withEnv({ OAUTH_GITHUB_CLIENT_ID: 'client-id' }, () => {
    const response = authGet(new Request('https://preview-abc.vercel.app/api/auth'));

    assert.equal(response.status, 302);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const location = new URL(response.headers.get('location') ?? '');
    assert.equal(`${location.origin}${location.pathname}`, 'https://github.com/login/oauth/authorize');
    assert.equal(location.searchParams.get('client_id'), 'client-id');
    assert.equal(location.searchParams.get('scope'), 'repo');
    assert.equal(
      location.searchParams.has('redirect_uri'),
      false,
      'api/auth.ts must omit redirect_uri so GitHub uses the OAuth App callback URL instead of a drifting host',
    );

    const state = location.searchParams.get('state');
    assert.ok(state && state.length >= 16, 'Expected a random CSRF state parameter');

    const cookie = response.headers.get('set-cookie') ?? '';
    assert.match(cookie, new RegExp(`^oauth_state=${state};`));
    assert.match(cookie, /Path=\/api/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
  });
});

test('/api/auth returns 500 when OAUTH_GITHUB_CLIENT_ID is missing', () => {
  withEnv({ OAUTH_GITHUB_CLIENT_ID: undefined }, () => {
    const response = authGet(new Request('https://www.jorgeherrera.me/api/auth'));
    assert.equal(response.status, 500);
  });
});

test('public/admin/config.yml pins the canonical www origin consistently', () => {
  const config = readAdminConfig();
  const expectedOrigin = 'https://www.jorgeherrera.me';

  assert.equal(
    new URL(config.baseUrl).origin,
    expectedOrigin,
    'backend.base_url in public/admin/config.yml must use https://www.jorgeherrera.me (Vercel redirects apex -> www)',
  );
  assert.equal(new URL(config.siteUrl).origin, expectedOrigin);
  assert.equal(new URL(config.displayUrl).origin, expectedOrigin);
  assert.equal(new URL(config.logoUrl).origin, expectedOrigin);
  assert.equal(config.authEndpoint, 'api/auth');
});

test('/api/callback rejects missing or mismatched CSRF state without calling GitHub', async () => {
  let fetchCalled = false;
  const request = new Request(
    'https://www.jorgeherrera.me/api/callback?code=code-abc&state=expected',
    { headers: { cookie: 'oauth_state=different' } },
  );

  const response = await withEnv(
    { OAUTH_GITHUB_CLIENT_ID: 'client-id', OAUTH_GITHUB_CLIENT_SECRET: 'client-secret' },
    () =>
      withMockFetch(
        async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called on CSRF mismatch');
        },
        () => callbackGet(request),
      ),
  );

  assert.equal(fetchCalled, false);
  const html = await response.text();
  assert.match(html, /authorization:github:error:/);
  assert.match(response.headers.get('set-cookie') ?? '', /oauth_state=;.*Max-Age=0/);
});

test('/api/callback handshake survives junk messages, rejects untrusted origins, and delivers once to config.yml base_url', async () => {
  const config = readAdminConfig();
  const cmsOrigin = new URL(config.baseUrl).origin;
  const html = await getSuccessHandshakeHtml('gho_secret_token');

  const sent = [];
  const opener = {
    closed: false,
    postMessage(message, targetOrigin) {
      sent.push({ message, targetOrigin });
    },
  };

  const popup = runHandshakeScript(html, { opener });

  // Advance once so the popup sends its initial handshake ping
  popup.tick();
  assert.ok(
    sent.some((entry) => entry.message === 'authorizing:github'),
    'Popup must ping window.opener with "authorizing:github"',
  );

  // Unrelated message arriving before the CMS echo (e.g. browser extension)
  // must NOT consume the listener ({ once: true } regression from PR #41)
  popup.dispatchMessage({ source: 'browser-extension', hello: true }, 'https://extension.invalid');

  // Untrusted origin echoing the handshake must NEVER receive the token
  popup.dispatchMessage('authorizing:github', 'https://evil.example');
  assert.equal(
    sent.filter((entry) => String(entry.message).includes('gho_secret_token')).length,
    0,
    'Token must never be delivered to an untrusted origin',
  );

  // Real CMS echo from config.yml's base_url origin
  popup.dispatchMessage('authorizing:github', cmsOrigin);

  const tokenDeliveries = sent.filter((entry) =>
    String(entry.message).startsWith('authorization:github:success:'),
  );
  assert.equal(
    tokenDeliveries.length,
    1,
    `Expected token delivery to ${cmsOrigin} (check SITE_ORIGIN / ALLOWED_OPENER_ORIGINS in api/callback.ts match config.yml base_url)`,
  );
  assert.equal(tokenDeliveries[0].targetOrigin, cmsOrigin);
  assert.equal(
    tokenDeliveries[0].message,
    `authorization:github:success:${JSON.stringify({ provider: 'github', token: 'gho_secret_token' })}`,
  );

  // Duplicate echo must not deliver a second time, and next tick clears interval
  popup.dispatchMessage('authorizing:github', cmsOrigin);
  assert.equal(
    sent.filter((entry) => String(entry.message).startsWith('authorization:github:success:')).length,
    1,
  );
  popup.tick();
  assert.equal(popup.activeIntervals(), 0);
});

test('/api/callback handshake retries pings until the opener echoes', async () => {
  const cmsOrigin = new URL(readAdminConfig().baseUrl).origin;
  const html = await getSuccessHandshakeHtml('gho_retry_token');

  const pings = [];
  const deliveries = [];
  const opener = {
    closed: false,
    postMessage(message, targetOrigin) {
      if (message === 'authorizing:github') pings.push(targetOrigin);
      else deliveries.push({ message, targetOrigin });
    },
  };

  const popup = runHandshakeScript(html, { opener });
  popup.tick();
  popup.tick();
  assert.ok(pings.length >= 2, 'Popup must retry pings when the opener has not echoed yet (PR #42)');

  popup.dispatchMessage('authorizing:github', cmsOrigin);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].targetOrigin, cmsOrigin);
});

test('/api/callback handshake detects missing or closed window.opener without hanging', async () => {
  const cmsOrigin = new URL(readAdminConfig().baseUrl).origin;
  const html = await getSuccessHandshakeHtml('gho_closed_token');

  const missing = runHandshakeScript(html, { opener: null });
  assert.equal(missing.activeIntervals(), 0);
  assert.ok(
    missing.statusText().includes(`${cmsOrigin}/admin/`),
    `Expected recovery instructions pointing to ${cmsOrigin}/admin/, got: "${missing.statusText()}"`,
  );

  let posted = false;
  const closed = runHandshakeScript(html, {
    opener: {
      closed: true,
      postMessage() {
        posted = true;
      },
    },
  });
  assert.equal(posted, false, 'Must not postMessage to a closed opener (PR #42)');
  assert.equal(closed.activeIntervals(), 0);
  assert.ok(
    closed.statusText().includes(`${cmsOrigin}/admin/`),
    `Expected recovery instructions pointing to ${cmsOrigin}/admin/, got: "${closed.statusText()}"`,
  );
});
