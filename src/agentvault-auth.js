/**
 * src/agentvault-auth.js — pure helpers for the Agent Vault OAuth flow.
 *
 * Agent Vault holds the agent wallet key — KORIN never sees a private key
 * and never needs one. Sign-in is standard OAuth 2.0 authorization-code
 * with PKCE (S256) against https://auth.agentvault.io, discovered from
 * https://mcp.agentvault.io/.well-known/oauth-authorization-server.
 * Tokens are exchanged and held server-side only; the browser never sees
 * a code, access token, or refresh token.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const AV_ISSUER = 'https://auth.agentvault.io';
export const AV_MCP_URL = 'https://mcp.agentvault.io/mcp';
export const AV_SCOPE = 'openid profile email offline_access';
export const AV_SESSION_COOKIE = 'korin_av_session';

export function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

/** RFC 7636 PKCE pair: 32-byte verifier, S256 challenge. */
export function createPkcePair() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: challengeForVerifier(verifier) };
}

export function challengeForVerifier(verifier) {
  return base64url(createHash('sha256').update(verifier, 'utf8').digest());
}

/** Fresh, unguessable OAuth state value (single-use, per login attempt). */
export function createState() {
  return base64url(randomBytes(32));
}

export function statesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function buildAuthorizeUrl({ clientId, redirectUri, scope, state, challenge }) {
  const url = new URL(`${AV_ISSUER}/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/**
 * pay_request may only target the Buy gateway hosts documented by
 * Agent Vault. Anything else is refused before a request is made.
 */
export function isAllowedPayUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    return u.hostname === 'gateway.usebuy.ai' || u.hostname === 'usebuy.ai';
  } catch {
    return false;
  }
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(value, { secure = false, maxAge = 3600 } = {}) {
  const parts = [
    `${AV_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${maxAge}`,
    'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
