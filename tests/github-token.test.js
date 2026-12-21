/**
 * github-token.test.js — every GitHub read must be able to authenticate.
 *
 * The unauthenticated REST limit is 60 calls/hour; one baseline observation
 * is one call per pinned file, so an unauthenticated reader can exhaust the
 * budget inside a single verification. These tests pin the resolution order
 * and the header contract without touching the developer's keychain.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { resolveGithubToken, githubHeaders } from '../src/github-token.js';

const ORIGINAL_TOKEN = process.env.GITHUB_TOKEN;

test.afterEach(() => {
  if (ORIGINAL_TOKEN === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = ORIGINAL_TOKEN;
});

test('GITHUB_TOKEN env var wins and is sent as a Bearer header', () => {
  process.env.GITHUB_TOKEN = 'test-token-123';
  assert.strictEqual(resolveGithubToken(), 'test-token-123');
  assert.strictEqual(githubHeaders().Authorization, 'Bearer test-token-123');
});

test('headers always carry the GitHub Accept value', () => {
  process.env.GITHUB_TOKEN = 'test-token-123';
  assert.strictEqual(githubHeaders().Accept, 'application/vnd.github+json');
});

test('token resolution never throws — it degrades to null', () => {
  // No keychain access is guaranteed in CI, so a failure must surface as
  // "no token", not as an exception that aborts the whole verification.
  process.env.GITHUB_TOKEN = '';
  const t = resolveGithubToken();
  assert.ok(t === null || typeof t === 'string');
  if (t === null) {
    const h = githubHeaders();
    assert.strictEqual(h.Authorization, undefined, 'no token → no Authorization header');
  }
});

test('the browser-facing fetch module stays free of node: imports', () => {
  // src/main.js bundles crypto-utils.js. A node:child_process import there
  // would break the build, which is why token plumbing lives in github-token.
  const src = readFileSync(new URL('../src/crypto-utils.js', import.meta.url), 'utf8');
  assert.ok(!/from ['"]node:/.test(src), 'crypto-utils must not import node: builtins');
});
