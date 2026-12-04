/**
 * x402-payment.js — x402 payment protocol for MERGESET Self Agent ID track.
 *
 * The Self track requires verified-agent payment via x402: the agent presents
 * a valid Self Agent ID (ERC-721), receives a payment payload, and the client
 * settles via x402 after CI verification.
 *
 * x402 is an open standard for HTTP-based micropayments using the X-Payment
 * header. The client pays only when the agent proves successful completion.
 *
 * Pure, deterministic, testable without a live x402 integration.
 */

/**
 * x402 payment payload.
 * @typedef {Object} X402Payment
 * @property {string} scheme — "x402"
 * @property {string} network — "celo" | "alfajores"
 * @property {string} payTo — recipient address
 * @property {string} maxAmount — maximum amount in USDC minor units
 * @property {string} resource — the resource being paid for (job ID)
 * @property {string} description — human-readable description
 * @property {string} mimeType — content type of the resource
 * @property {Object} ext — extension payload (agent ID proof, CI result)
 * @property {string} signature — client signature authorizing payment
 * @property {number} createdAt
 */

/**
 * Create an x402 payment payload for a completed job.
 * @param {Object} params
 * @param {string} params.payTo — agent address
 * @param {string} params.amount — amount in USDC minor units
 * @param {string} params.jobId
 * @param {Object} params.agentIdProof — { tokenId, holderAddress, valid }
 * @param {Object} params.ciResult — CI evaluation result
 * @returns {X402Payment}
 */
export function createX402Payment(params) {
  return {
    scheme: 'x402',
    network: 'celo',
    payTo: params.payTo,
    maxAmount: String(params.amount),
    resource: `mergeset://job/${params.jobId}`,
    description: `MERGESET job ${params.jobId} — CI-gated agent payment`,
    mimeType: 'application/json',
    ext: {
      agentIdProof: params.agentIdProof,
      ciResult: {
        passed: params.ciResult.passed,
        testsPassed: params.ciResult.testsPassed,
        testsRun: params.ciResult.testsRun,
        decision: params.ciResult.decision,
      },
    },
    signature: null, // signed by the client after verification
    createdAt: Date.now(),
  }
}

/**
 * Validate that an x402 payment payload is complete and signed.
 * @param {X402Payment} payment
 * @returns {Object} { valid, reason }
 */
export function validateX402Payment(payment) {
  if (payment.scheme !== 'x402') {
    return { valid: false, reason: 'scheme must be x402' }
  }
  if (!payment.payTo) return { valid: false, reason: 'payTo required' }
  if (!payment.maxAmount || Number(payment.maxAmount) <= 0) {
    return { valid: false, reason: 'maxAmount must be positive' }
  }
  if (!payment.ext?.agentIdProof?.valid) {
    return { valid: false, reason: 'agent ID proof required and valid' }
  }
  if (!payment.ext?.ciResult?.passed) {
    return { valid: false, reason: 'CI must pass before payment' }
  }
  if (!payment.signature) {
    return { valid: false, reason: 'client signature required' }
  }
  return { valid: true, reason: null }
}

/**
 * Build an x402 payment response header value.
 * @param {X402Payment} payment
 * @returns {string}
 */
export function x402PaymentHeader(payment) {
  return `x402:${JSON.stringify(payment)}`
}
