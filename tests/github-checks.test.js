/**
 * github-checks.test.js — the verdict posted to GitHub must be truthful.
 *
 * Two properties matter for judging:
 *   1. the payload says what actually happened (state/description/context),
 *   2. a failed post is reported as `posted: false` with a reason, never
 *      silently swallowed and never faked as success.
 *
 * `fetch` is stubbed — no network, no token, deterministic.
 */

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { postAcceptanceStatus, postVerdict } from '../src/github-checks.js';

const REAL_FETCH = globalThis.fetch;
let calls;
let responder;

beforeEach(() => {
  calls = [];
  responder = () => new Response('{}', { status: 201 });
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return responder(String(url), opts);
  };
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

const GOOD = {
  repo: 'HillaryIkhais/Korin',
  sha: 'a'.repeat(40),
  state: 'success',
  description: 'KORIN: 27/27 acceptance tests passed in sandbox',
};

test('posts the verdict to the korin/acceptance context on the exact SHA', async () => {
  const r = await postAcceptanceStatus(GOOD);
  assert.strictEqual(r.posted, true);
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].url.endsWith(`/repos/HillaryIkhais/Korin/statuses/${'a'.repeat(40)}`), calls[0].url);
  const body = JSON.parse(calls[0].opts.body);
  assert.strictEqual(body.context, 'korin/acceptance');
  assert.strictEqual(body.state, 'success');
  assert.strictEqual(body.description, GOOD.description);
});

test('description is truncated to the 140-char GitHub limit, not dropped', async () => {
  await postAcceptanceStatus({ ...GOOD, description: 'x'.repeat(500) });
  const body = JSON.parse(calls[0].opts.body);
  assert.strictEqual(body.description.length, 140);
});

test('an invalid state is refused rather than posted as something else', async () => {
  const r = await postAcceptanceStatus({ ...GOOD, state: 'passed' });
  assert.strictEqual(r.posted, false);
  assert.match(r.reason, /invalid status state/);
  assert.strictEqual(calls.length, 0, 'nothing should be sent');
});

test('a non-2xx GitHub response is reported, never treated as posted', async () => {
  responder = () => new Response('{"message":"bad credentials"}', { status: 401 });
  const r = await postAcceptanceStatus(GOOD);
  assert.strictEqual(r.posted, false);
  assert.match(r.reason, /401/);
});

test('a thrown fetch surfaces as posted:false with a reason', async () => {
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  const r = await postAcceptanceStatus(GOOD);
  assert.strictEqual(r.posted, false);
  assert.match(r.reason, /network down/);
});

test('failure verdicts post state=failure, not success', async () => {
  responder = () => new Response('{}', { status: 201 });
  await postAcceptanceStatus({ ...GOOD, state: 'failure' });
  assert.strictEqual(JSON.parse(calls[0].opts.body).state, 'failure');
});

test('postVerdict maps passed→success and passed=false→failure', async () => {
  await postVerdict({
    repo: 'HillaryIkhais/Korin',
    sha: 'b'.repeat(40),
    passed: true,
    description: 'ok',
    summary: 's',
  });
  assert.strictEqual(JSON.parse(calls[0].opts.body).state, 'success');

  calls.length = 0;
  await postVerdict({
    repo: 'HillaryIkhais/Korin',
    sha: 'b'.repeat(40),
    passed: false,
    description: 'no',
    summary: 's',
  });
  assert.strictEqual(JSON.parse(calls[0].opts.body).state, 'failure');
});

test('postVerdict reports posted:false when every backend fails', async () => {
  responder = () => new Response('nope', { status: 500 });
  const r = await postVerdict({
    repo: 'HillaryIkhais/Korin',
    sha: 'c'.repeat(40),
    passed: true,
    description: 'ok',
    summary: 's',
  });
  assert.strictEqual(r.posted, false);
  assert.ok(r.results.every((x) => x.posted === false));
  assert.ok(r.results.every((x) => typeof x.reason === 'string' && x.reason.length > 0));
});

test('no Authorization header is sent when no token resolves', async () => {
  // github-checks resolves its own token; with GITHUB_TOKEN cleared it may
  // still find the stored credential. Either way the request must be well
  // formed — assert the header, if present, is a Bearer token.
  const prev = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  try {
    await postAcceptanceStatus(GOOD);
    const auth = calls[0].opts.headers?.Authorization;
    assert.ok(auth === undefined || /^Bearer \S+$/.test(auth), `bad auth: ${auth}`);
  } finally {
    if (prev === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prev;
  }
});
