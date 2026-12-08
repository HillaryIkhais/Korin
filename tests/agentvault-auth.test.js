import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPkcePair, challengeForVerifier, createState, statesEqual,
  buildAuthorizeUrl, isAllowedPayUrl, parseCookies, sessionCookie,
} from '../src/agentvault-auth.js';

test('PKCE S256 known-answer vector (verified independently)', () => {
  // base64url(sha256(verifier)) — computed outside this codebase.
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjX';
  assert.equal(challengeForVerifier(verifier), 'MzGuVmuCfiyhtA8T4e8WBVUlbW1KtArN4Sk-n-PRX_s');
});

test('PKCE pairs are fresh and well-formed', () => {
  const a = createPkcePair();
  const b = createPkcePair();
  assert.notEqual(a.verifier, b.verifier);
  assert.equal(a.challenge, challengeForVerifier(a.verifier));
  assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.challenge, /^[A-Za-z0-9_-]{43}$/);
});

test('OAuth state is unique per attempt and compared in constant time', () => {
  const s1 = createState();
  const s2 = createState();
  assert.notEqual(s1, s2);
  assert.equal(statesEqual(s1, s1), true);
  assert.equal(statesEqual(s1, s2), false);
  assert.equal(statesEqual(s1, 'short'), false);
  assert.equal(statesEqual(s1, undefined), false);
  assert.equal(statesEqual(undefined, s1), false);
});

test('authorize URL carries PKCE, state, and the deployed redirect_uri (never localhost)', () => {
  const url = new URL(buildAuthorizeUrl({
    clientId: 'client_test',
    redirectUri: 'https://korin.example.com/callback',
    scope: 'openid profile email offline_access',
    state: 'state123',
    challenge: 'challenge123',
  }));
  assert.equal(url.origin + url.pathname, 'https://auth.agentvault.io/oauth2/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge123');
  assert.equal(url.searchParams.get('state'), 'state123');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://korin.example.com/callback');
  assert.ok(!url.searchParams.get('redirect_uri').includes('localhost'));
});

test('pay_request URLs are restricted to the Buy gateway hosts', () => {
  assert.equal(isAllowedPayUrl('https://gateway.usebuy.ai/chainstack/celo'), true);
  assert.equal(isAllowedPayUrl('https://usebuy.ai/google/vm'), true);
  assert.equal(isAllowedPayUrl('https://evil.example.com/chainstack/celo'), false);
  assert.equal(isAllowedPayUrl('http://gateway.usebuy.ai/chainstack/celo'), false);
  assert.equal(isAllowedPayUrl('gateway.usebuy.ai/chainstack/celo'), false);
  assert.equal(isAllowedPayUrl(''), false);
});

test('session cookie is httpOnly and round-trips', () => {
  const cookie = sessionCookie('abc-123', { secure: true });
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  const parsed = parseCookies(`other=1; korin_av_session=abc-123`);
  assert.equal(parsed.korin_av_session, 'abc-123');
  assert.equal(parsed.other, '1');
});
