/**
 * tests/attribution-tag.test.js — ERC-8021 attribution suffix.
 *
 * The browser loads src/attribution-tag.js directly, so it cannot import
 * the canonical `@celo/attribution-tags` package (bare npm specifiers do
 * not resolve without a bundler). These tests are the guard: they assert
 * that the browser-side encoder produces byte-for-byte the same suffix as
 * the canonical package, and that it decodes back to the same codes.
 *
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  toDataSuffix as canonicalToDataSuffix,
  fromDataSuffix as canonicalFromDataSuffix,
  codeFromRepo,
} from '@celo/attribution-tags'

import {
  ATTRIBUTION_CODES,
  ATTRIBUTION_REPO_CODE,
  ATTRIBUTION_SUFFIX,
  ATTRIBUTION_TAG,
  appendTagToCalldata,
  tagToBytes,
  tagTransactionRequest,
  toDataSuffix,
} from '../src/attribution-tag.js'

test('the suffix matches the canonical @celo/attribution-tags encoder byte for byte', () => {
  assert.equal(ATTRIBUTION_SUFFIX, canonicalToDataSuffix(ATTRIBUTION_CODES))
})

test('the suffix decodes back to both codes', () => {
  const decoded = canonicalFromDataSuffix(ATTRIBUTION_SUFFIX)
  assert.ok(decoded, 'the canonical decoder must accept the suffix')
  assert.deepEqual(decoded.codes, ATTRIBUTION_CODES)
  assert.equal(decoded.schemaId, 0)
})

test('the repository code is the one derived from this repo slug', () => {
  assert.equal(codeFromRepo('HillaryIkhais/Korin'), ATTRIBUTION_REPO_CODE)
})

test('the enrollment tag and repository code are both carried', () => {
  assert.equal(ATTRIBUTION_CODES.length, 2)
  assert.ok(ATTRIBUTION_CODES.includes(ATTRIBUTION_TAG))
  assert.ok(ATTRIBUTION_CODES.includes(ATTRIBUTION_REPO_CODE))
})

test('single-code suffixes match the canonical encoder too', () => {
  for (const code of ATTRIBUTION_CODES) {
    assert.equal(toDataSuffix(code), canonicalToDataSuffix(code))
  }
})

test('invalid codes are rejected', () => {
  assert.throws(() => toDataSuffix('CELO_ABC'), /invalid code/)
  assert.throws(() => toDataSuffix('celo abc'), /invalid code/)
  assert.throws(() => toDataSuffix([]), /at least one code/)
})

test('appending the suffix preserves the original calldata as a prefix', () => {
  const calldata = '0xdeadbeef'
  const tagged = appendTagToCalldata(calldata)
  assert.ok(tagged.startsWith(calldata))
  assert.equal(tagged, `0xdeadbeef${ATTRIBUTION_SUFFIX.slice(2)}`)
})

test('the request middleware only touches requests that carry data', () => {
  assert.deepEqual(tagTransactionRequest({ to: '0xabc' }), { to: '0xabc' })
  const tagged = tagTransactionRequest({ to: '0xabc', data: '0x1234' })
  assert.equal(tagged.data, `0x1234${ATTRIBUTION_SUFFIX.slice(2)}`)
})

test('the raw byte form has the same length as the hex', () => {
  assert.equal(tagToBytes().length, (ATTRIBUTION_SUFFIX.length - 2) / 2)
})
