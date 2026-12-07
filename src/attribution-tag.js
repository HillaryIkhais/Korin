/**
 * attribution-tag.js — ERC-8021 attribution tag for Celo mainnet transactions.
 *
 * Every transaction sent from KORIN on Celo mainnet must carry the
 * entry's attribution tag appended to its calldata. Untagged transactions
 * are never credited by the hackathon, and there is no backfill.
 *
 * Two codes are carried:
 *   - celo_283eadaac3cd — the tag issued to KORIN at hackathon enrollment
 *   - celo_508217fa7c41 — the code derived from this repository
 *     (codeFromRepo("HillaryIkhais/Korin"))
 *
 * ERC-8021 allows a multi-code suffix, so both are attached in one
 * transaction and the hackathon can credit either.
 *
 * ── Wire format ──────────────────────────────────────────────────────────────
 *
 * Schema 0 (canonical registry), as implemented by `ox/erc8021`:
 *
 *   codes ∥ codesLength (1 byte) ∥ schemaId (1 byte) ∥ ercSuffix (15 bytes)
 *
 *   codes      — the codes as ASCII, comma separated
 *   codesLength— byte length of the ASCII codes
 *   schemaId   — 0x00 for the canonical registry
 *   ercSuffix  — 0x80218021802180218021802180218021
 *
 * For KORIN's two codes that is:
 *
 *   0x63656c6f5f3238336561646161633363642c63656c6f5f353038323137666137633431
 *     23 00 80218021802180218021802180218021
 *
 * This module encodes that suffix itself rather than importing
 * `@celo/attribution-tags`, because the browser loads this file directly
 * (no bundler) and cannot resolve bare npm specifiers. The encoding is
 * NOT hand-waved: `test/attribution-tag.test.js` asserts byte-for-byte
 * equality with `toDataSuffix()` from the canonical package.
 *
 * Docs: https://github.com/celo-org/attribution-tags
 *
 * @module attribution-tag
 */

/** ERC-8021 attribution tag issued to KORIN at hackathon enrollment. */
export const ATTRIBUTION_TAG = 'celo_283eadaac3cd'

/** The code derived from this repository's GitHub slug. */
export const ATTRIBUTION_REPO_CODE = 'celo_508217fa7c41'

/** Every code KORIN attaches, in the order the suffix encodes them. */
export const ATTRIBUTION_CODES = [ATTRIBUTION_TAG, ATTRIBUTION_REPO_CODE]

/** The ERC-8021 terminator that marks the end of the suffix. */
export const ERC_8021_SUFFIX = '80218021802180218021802180218021'

/** Schema id for the canonical registry. */
export const ATTRIBUTION_SCHEMA_ID = 0

const CODE_RE = /^[a-z0-9_]{1,32}$/

/** ASCII -> lowercase hex. */
function asciiToHex(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    out += text.charCodeAt(i).toString(16).padStart(2, '0')
  }
  return out
}

/**
 * Encode one or more attribution codes into an ERC-8021 calldata suffix.
 *
 * @param {string|string[]} codes — attribution codes, e.g. 'celo_abc123'
 * @returns {string} the suffix as a 0x-prefixed hex string
 */
export function toDataSuffix(codes) {
  const list = typeof codes === 'string' ? [codes] : [...codes]
  if (list.length === 0) {
    throw new Error('toDataSuffix: at least one code is required')
  }
  for (const code of list) {
    if (!CODE_RE.test(code)) {
      throw new Error(
        `toDataSuffix: invalid code ${JSON.stringify(code)} — codes must match /^[a-z0-9_]{1,32}$/`
      )
    }
  }
  const ascii = list.join(',')
  const codesLength = ascii.length
  if (codesLength > 255) {
    throw new Error('toDataSuffix: codes are too long for the 1-byte length field')
  }
  return (
    '0x' +
    asciiToHex(ascii) +
    codesLength.toString(16).padStart(2, '0') +
    ATTRIBUTION_SCHEMA_ID.toString(16).padStart(2, '0') +
    ERC_8021_SUFFIX
  )
}

/**
 * The canonical ERC-8021 data suffix for KORIN's mainnet transactions.
 * This is the exact byte string the hackathon's verifier decodes.
 */
export const ATTRIBUTION_SUFFIX = toDataSuffix(ATTRIBUTION_CODES)

/**
 * Convert the suffix to its raw byte representation.
 * @returns {Uint8Array} the suffix bytes (not the ASCII tag)
 */
export function tagToBytes() {
  const hex = ATTRIBUTION_SUFFIX.startsWith('0x')
    ? ATTRIBUTION_SUFFIX.slice(2)
    : ATTRIBUTION_SUFFIX
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

/**
 * Append the attribution tag to a calldata hex string.
 * @param {string} calldata — hex-encoded calldata (with or without 0x prefix)
 * @returns {string} calldata with the ERC-8021 suffix appended
 */
export function appendTagToCalldata(calldata) {
  const clean = calldata.startsWith('0x') ? calldata.slice(2) : calldata
  const suffixHex = ATTRIBUTION_SUFFIX.startsWith('0x')
    ? ATTRIBUTION_SUFFIX.slice(2)
    : ATTRIBUTION_SUFFIX
  return `0x${clean}${suffixHex}`
}

/**
 * Viem-compatible request middleware: appends the attribution tag to
 * transaction calldata before it is sent.
 * @param {Object} request — viem transaction request with `data` field
 * @returns {Object} request with tagged calldata
 */
export function tagTransactionRequest(request) {
  if (!request.data) return request
  return {
    ...request,
    data: appendTagToCalldata(request.data),
  }
}
