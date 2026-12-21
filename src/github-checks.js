/**
 * github-checks.js — post KORIN's verification verdict onto GitHub so the
 * result appears on the actual pull request.
 *
 * Two backends, tried in order of what is configured:
 *
 *   1. COMMIT STATUS (default) — `context: korin/acceptance`. Works with a
 *      classic PAT (`repo` scope). Shows as the green/red check row on the PR.
 *   2. CHECK RUN (richer) — requires a GitHub App, because GitHub's Checks
 *      API refuses PATs with "You must authenticate via a GitHub App."
 *      Configure GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY_PATH +
 *      GITHUB_APP_INSTALLATION_ID to enable the output panel with the full
 *      evidence summary.
 *
 * Token resolution for the status backend:
 *   GITHUB_TOKEN env var, else `git credential fill` (local-demo convenience:
 *      the same stored credential `git push` already uses).
 *
 * Every post is honest: failures to post are reported as `posted: false`
 * with the reason — never silently swallowed, never faked.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createSign } from 'node:crypto'
import { encodeRepoSlug } from './ci-verifier.js'

const API = 'https://api.github.com'
const CONTEXT = 'korin/acceptance'

/** Resolve a GitHub token: env first, then the stored git credential. */
export function resolveGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: 5000,
    })
    const match = out.match(/^password=(.+)$/m)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

/**
 * Post the acceptance verdict as a commit status (the PR check row).
 *
 * @param {Object} p
 * @param {string} p.repo — "owner/name"
 * @param {string} p.sha — 40-hex head SHA of the PR
 * @param {'success'|'failure'|'pending'} p.state
 * @param {string} p.description — ≤140 chars shown on the check row
 * @param {string} [p.targetUrl] — link the check points at (evidence)
 * @param {string} [p.token]
 * @returns {Promise<{ posted: boolean, reason?: string, url?: string, state?: string }>}
 */
export async function postAcceptanceStatus({ repo, sha, state, description, targetUrl, token }) {
  const t = token || resolveGithubToken()
  if (!t) {
    return { posted: false, reason: 'no GitHub token available (set GITHUB_TOKEN)' }
  }
  if (!['success', 'failure', 'pending'].includes(state)) {
    return { posted: false, reason: `invalid status state: ${state}` }
  }
  try {
    const res = await fetch(`${API}/repos/${encodeRepoSlug(repo)}/statuses/${sha}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${t}`, Accept: 'application/vnd.github+json' },
      body: JSON.stringify({
        state,
        description: String(description).slice(0, 140),
        context: CONTEXT,
        ...(targetUrl ? { target_url: targetUrl } : {}),
      }),
    })
    if (!res.ok) {
      return { posted: false, reason: `GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}` }
    }
    const data = await res.json()
    return { posted: true, url: data.url, state: data.state, backend: 'commit-status' }
  } catch (err) {
    return { posted: false, reason: String(err.message || err) }
  }
}

// ---------------------------------------------------------------------------
// GitHub App backend (optional — richer check-run output panel)
// ---------------------------------------------------------------------------

function appConfigured() {
  return Boolean(
    process.env.GITHUB_APP_ID &&
      process.env.GITHUB_APP_PRIVATE_KEY_PATH &&
      process.env.GITHUB_APP_INSTALLATION_ID
  )
}

/** Sign a GitHub App JWT (RS256, 9-minute max lifetime). */
function appJwt() {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const iat = Math.floor(Date.now() / 1000)
  const payload = Buffer.from(
    JSON.stringify({ iat: iat - 60, exp: iat + 540, iss: process.env.GITHUB_APP_ID })
  ).toString('base64url')
  const sign = createSign('RSA-SHA256')
  sign.update(`${header}.${payload}`)
  const pem = readFileSync(process.env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8')
  const signature = sign.sign(pem).toString('base64url')
  return `${header}.${payload}.${signature}`
}

/** Exchange the App JWT for a short-lived installation token. */
async function installationToken() {
  const jwt = appJwt()
  const res = await fetch(
    `${API}/app/installations/${process.env.GITHUB_APP_INSTALLATION_ID}/access_tokens`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json' },
    }
  )
  if (!res.ok) throw new Error(`installation token exchange failed: ${res.status}`)
  const data = await res.json()
  return data.token
}

/**
 * Post the acceptance verdict as a GitHub App check-run (requires App config).
 * Returns { posted: false, reason } when the App is not configured — callers
 * fall back to the commit status backend.
 */
export async function postAcceptanceCheckRun({ repo, sha, conclusion, title, summary }) {
  if (!appConfigured()) {
    return { posted: false, reason: 'GitHub App not configured (GITHUB_APP_ID / KEY / INSTALLATION_ID)' }
  }
  try {
    const token = await installationToken()
    const createRes = await fetch(`${API}/repos/${encodeRepoSlug(repo)}/check-runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      body: JSON.stringify({
        name: CONTEXT,
        head_sha: sha,
        status: 'completed',
        conclusion,
        completed_at: new Date().toISOString(),
        output: { title, summary: String(summary).slice(0, 65535) },
      }),
    })
    if (!createRes.ok) {
      return { posted: false, reason: `check-run API ${createRes.status}: ${(await createRes.text()).slice(0, 200)}` }
    }
    const data = await createRes.json()
    return { posted: true, url: data.html_url, backend: 'check-run' }
  } catch (err) {
    return { posted: false, reason: String(err.message || err) }
  }
}

/**
 * Post a verdict with both backends — check-run when the App is configured,
 * commit status otherwise (or additionally when both work).
 *
 * @returns {Promise<{ posted: boolean, results: Object[] }>}
 */
export async function postVerdict({ repo, sha, passed, description, summary, targetUrl }) {
  const results = []

  if (appConfigured()) {
    results.push(
      await postAcceptanceCheckRun({
        repo,
        sha,
        conclusion: passed ? 'success' : 'failure',
        title: description,
        summary,
      })
    )
  }

  results.push(
    await postAcceptanceStatus({
      repo,
      sha,
      state: passed ? 'success' : 'failure',
      description,
      targetUrl,
    })
  )

  return { posted: results.some((r) => r.posted), results }
}
