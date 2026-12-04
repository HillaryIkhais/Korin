/**
 * tests/x402-payment.test.js — Unit tests for src/x402-payment.js
 * Run with: node --test tests/*.test.js
 */

import assert from 'node:assert/strict'
import {
  createX402Payment,
  validateX402Payment,
  x402PaymentHeader,
} from '../src/x402-payment.js'

// ---------------------------------------------------------------------------
// createX402Payment
// ---------------------------------------------------------------------------

const payment = createX402Payment({
  payTo: '0xAgent',
  amount: 10000,
  jobId: 'job_1',
  agentIdProof: { tokenId: '1', holderAddress: '0xAgent', valid: true },
  ciResult: { passed: true, testsPassed: 4, testsRun: 4, decision: 'RELEASE_PAYMENT' },
})

assert.strictEqual(payment.scheme, 'x402')
assert.strictEqual(payment.network, 'celo')
assert.strictEqual(payment.payTo, '0xAgent')
assert.strictEqual(payment.maxAmount, '10000')
assert.strictEqual(payment.resource, 'mergeset://job/job_1')
assert.ok(payment.description.includes('MERGESET job job_1'))
assert.ok(payment.ext.agentIdProof.valid)
assert.ok(payment.ext.ciResult.passed)
assert.strictEqual(payment.signature, null)
assert.ok(payment.createdAt > 0)

// ---------------------------------------------------------------------------
// validateX402Payment
// ---------------------------------------------------------------------------

// Unsigned → invalid
const unsigned = validateX402Payment(payment)
assert.strictEqual(unsigned.valid, false)
assert.ok(unsigned.reason.includes('signature'))

// Signed → valid
const signed = { ...payment, signature: '0xclient_sig' }
const signedValid = validateX402Payment(signed)
assert.strictEqual(signedValid.valid, true)
assert.strictEqual(signedValid.reason, null)

// Missing agent ID proof
const noAgent = validateX402Payment({
  ...signed,
  ext: { ...signed.ext, agentIdProof: { valid: false } },
})
assert.strictEqual(noAgent.valid, false)

// CI not passed
const noCI = validateX402Payment({
  ...signed,
  ext: { ...signed.ext, ciResult: { ...signed.ext.ciResult, passed: false } },
})
assert.strictEqual(noCI.valid, false)

// ---------------------------------------------------------------------------
// x402PaymentHeader
// ---------------------------------------------------------------------------

const header = x402PaymentHeader(signed)
assert.ok(header.startsWith('x402:'))
assert.ok(header.includes('"scheme":"x402"'))

console.log('x402-payment.test.js: all assertions passed')
