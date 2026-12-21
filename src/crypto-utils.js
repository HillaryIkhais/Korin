/**
 * crypto-utils.js — Pure cryptographic and fetch utilities.
 *
 * These functions have no Node.js-specific dependencies and can run in
 * both Node.js and browser environments.
 */

/**
 * Base64 decode without relying on Node's Buffer global (works in browser).
 */
function base64Decode(input) {
  const binStr = atob(input.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  return bytes;
}

/**
 * SHA-256 hash of a string using the Web Crypto API.
 * @param {string} input
 * @returns {Promise<string>} hex digest
 */
export async function sha256Hex(input) {
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input)
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Encode an "owner/name" repository slug for a GitHub API path segment.
 * encodeURIComponent() over the whole slug produces "owner%2Fname", which
 * GitHub's contents endpoint rejects with 404 — encode each part separately.
 * @param {string} repo — "owner/name"
 * @returns {string}
 */
export function encodeRepoSlug(repo) {
  const parts = String(repo).split('/');
  const valid = parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p));
  if (!valid) {
    throw new Error(`Invalid repository slug: ${String(repo).slice(0, 120)}`);
  }
  return `${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
}

/**
 * Fetch a file's content from a GitHub repository at a given ref.
 * Public repos are readable without authentication.
 *
 * NOTE: this is the BROWSER path (src/main.js). It deliberately holds no
 * token — an unauthenticated read is 60/hour per IP, which is why the local
 * demo stack pins baselines server-side (scripts/korin-server.cjs) instead
 * of from the page. Node-side readers authenticate via github-token.js.
 *
 * @param {string} repo — "owner/name"
 * @param {string} path — file path, e.g. ".github/workflows/acceptance.yml"
 * @param {string} ref — branch, tag, or commit SHA
 * @returns {Promise<{ content: string, sha: string }>}
 */
export async function fetchGitHubFile(repo, path, ref) {
  const url = `https://api.github.com/repos/${encodeRepoSlug(repo)}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`;
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${path}@${ref}: ${await res.text().catch(() => '')}`);
  }
  const data = await res.json();
  if (data.encoding !== 'base64') {
    throw new Error(`Unexpected encoding ${data.encoding} for ${path}`);
  }
  const content = new TextDecoder().decode(base64Decode(data.content));
  return { content, sha: data.sha };
}

/**
 * Verify a receipt's signature and hash.
 * @param {Object} receipt
 * @returns {Promise<{ valid: boolean, reason: string | null }>}
 */
export async function verifyReceipt(receipt) {
  try {
    // 1. Verify the receipt hash (integrity of payload + signature binding)
    const payload = { ...receipt }
    delete payload.signature
    delete payload.signedAt
    delete payload.receiptHash
    const canonical = JSON.stringify(payload, Object.keys(payload).sort())
    const expectedHash = await sha256Hex(canonical + receipt.signature)
    if (expectedHash !== receipt.receiptHash) {
      return { valid: false, reason: 'receipt hash mismatch' }
    }

    // 2. Verify the ECDSA signature was produced by the claimed evaluator
    const [{ keccak256, recoverAddress }] = await Promise.all([
      import('viem'),
    ])
    const hash = keccak256(canonical)
    const recovered = await recoverAddress({ hash, signature: receipt.signature })
    if (recovered.toLowerCase() !== receipt.evaluator.toLowerCase()) {
      return {
        valid: false,
        reason: `signature does not match evaluator address (recovered ${recovered}, expected ${receipt.evaluator})`,
      }
    }

    return { valid: true, reason: null }
  } catch (err) {
    return { valid: false, reason: err.message }
  }
}
