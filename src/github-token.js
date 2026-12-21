/**
 * github-token.js — one place that resolves a GitHub API token.
 *
 * Unauthenticated GitHub REST calls are capped at 60/hour per IP, which a
 * single verification run can exhaust (each baseline observation is one call
 * per file). Authenticated calls get 5000/hour. Every GitHub read in KORIN
 * therefore goes through `githubHeaders()`.
 *
 * Resolution order:
 *   1. GITHUB_TOKEN env var
 *   2. the plaintext entry in ~/.git-credentials (the `store` helper)
 *   3. `git credential fill` — keychain-backed, and slow on macOS
 *      (4–20s observed), so it is the last resort, never the first.
 *
 * Returns null when nothing is available; callers then make an
 * unauthenticated request rather than failing, and the rate-limit error
 * surfaces honestly.
 *
 * Pure Node.js standard library.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Resolve a GitHub token, or null when none is available. */
export function resolveGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim()

  // Fast path: the `store` helper's file. Read directly rather than pay the
  // keychain round-trip.
  try {
    const lines = readFileSync(join(homedir(), '.git-credentials'), 'utf8').split('\n')
    for (const line of lines) {
      const m = /^https:\/\/[^:\s]+:([^@\s]+)@github\.com\/?$/i.exec(line.trim())
      if (m) return decodeURIComponent(m[1])
    }
  } catch {
    // fall through
  }

  try {
    const out = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      timeout: 30000,
    })
    const match = out.match(/^password=(.+)$/m)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

/**
 * Headers for a GitHub REST call, authenticated when a token is available.
 * @param {Object} [extra]
 * @returns {Object}
 */
export function githubHeaders(extra = {}) {
  const token = resolveGithubToken()
  return {
    Accept: 'application/vnd.github+json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  }
}
