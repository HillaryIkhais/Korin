/**
 * agent-id.js — Self Agent ID integration for MERGESET.
 *
 * Restricts the paid repair service to human-backed agents. Only agents
 * holding a valid Self Agent ID (ERC-721) may be assigned to a job.
 *
 * In the Celo two-track submission, Altana handles the bounded wallet and
 * execution, while Self Agent ID gates which agents can participate.
 *
 * Pure, deterministic, testable without a live Agent ID connection.
 */

/**
 * Agent ID registry state.
 * @typedef {Object} AgentIDRegistry
 * @property {Map<string, boolean>} holders — agent address => holds valid Agent ID
 * @property {number} totalHolders
 */

/**
 * Create an Agent ID registry.
 * @returns {AgentIDRegistry}
 */
export function createAgentIDRegistry() {
  return {
    holders: new Map(),
    totalHolders: 0,
  }
}

/**
 * Register that an address holds a valid Self Agent ID.
 * @param {AgentIDRegistry} registry
 * @param {string} agentAddress
 * @returns {void}
 */
export function registerHolder(registry, agentAddress) {
  if (!registry.holders.has(agentAddress)) {
    registry.holders.set(agentAddress, true)
    registry.totalHolders++
  }
}

/**
 * Check if an address holds a valid Agent ID.
 * @param {AgentIDRegistry} registry
 * @param {string} agentAddress
 * @returns {boolean}
 */
export function isHolder(registry, agentAddress) {
  return registry.holders.has(agentAddress)
}

/**
 * Validate that an agent is eligible for a job (holds Agent ID).
 * @param {AgentIDRegistry} registry
 * @param {string} agentAddress
 * @returns {Object} { eligible, reason }
 */
export function validateAgentEligibility(registry, agentAddress) {
  if (!isHolder(registry, agentAddress)) {
    return {
      eligible: false,
      reason: 'agent does not hold a valid Self Agent ID',
    }
  }
  return { eligible: true, reason: null }
}

/**
 * Get the count of distinct Agent ID holders.
 * @param {AgentIDRegistry} registry
 * @returns {number}
 */
export function holderCount(registry) {
  return registry.totalHolders
}
