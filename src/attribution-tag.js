/**
 * attribution-tag.js — ERC-8021 attribution tag for Celo mainnet transactions.
 *
 * Every transaction sent from KORIN on Celo mainnet must carry the
 * entry's attribution tag appended to its calldata. Untagged transactions
 * are never credited by the hackathon, and there is no backfill.
 *
 * Tag: celo_283eadaac3cd (issued at enrollment on Loops House)
 *
 * The tag is appended as raw bytes to the end of transaction calldata.
 * This module provides:
 *   - The tag constant and its byte encoding
 *   - A helper to append the tag to a calldata hex string
 *   - A viem-compatible middleware to append it to requests
 *
 * Docs: https://github.com/celo-org/attribution-tags
 *
 * @module attribution-tag
 */

// ERC-8021 attribution tag issued at KORIN's hackathon enrollment.
export const ATTRIBUTION_TAG = 'celo_283eadaac3cd'

/**
 * Convert the tag string to its raw byte representation.
 * Each pair of hex chars represents one byte. The tag string is
 * ASCII-encoded, then appended to calldata as raw bytes.
 * @returns {Uint8Array} the tag as raw bytes
 */
export function tagToBytes() {
  const bytes = new Uint8Array(ATTRIBUTION_TAG.length)
  for (let i = 0; i < ATTRIBUTION_TAG.length; i++) {
    bytes[i] = ATTRIBUTION_TAG.charCodeAt(i)
  }
  return bytes
}

/**
 * Append the attribution tag to a calldata hex string.
 * @param {string} calldata — hex-encoded calldata (with or without 0x prefix)
 * @returns {string} calldata with the attribution tag appended
 */
export function appendTagToCalldata(calldata) {
  const clean = calldata.startsWith('0x') ? calldata.slice(2) : calldata
  const tagBytes = tagToBytes()
  const tagHex = Array.from(tagBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `0x${clean}${tagHex}`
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
