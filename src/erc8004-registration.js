/**
 * erc8004-registration.js — ERC-8004 identity registration for MERGESET.
 *
 * ERC-8004 defines a self-sovereign identity layer for GitHub issue-based
 * job escrow. Workers register their identity once; employers can verify
 * that an agent holds a valid ERC-8004 identity before assigning a job.
 *
 * The Celo Self Agent ID track requires ERC-8004 registration and tagged
 * transactions across the event period.
 *
 * Pure, deterministic, testable without a live onchain deployment.
 */

/**
 * An ERC-8004 identity registration.
 * @typedef {Object} IdentityRegistration
 * @property {string} address — the registered identity address
 * @property {string} githubHandle — linked GitHub handle
 * @property {string} agentIdTokenId — Self Agent ID ERC-721 token ID
 * @property {string} registrationTx — transaction hash of registration
 * @property {number} registeredAt
 * @property {boolean} active
 */

/**
 * An identity registry (mock of the ERC-8004 contract).
 * @typedef {Object} IdentityRegistry
 * @property {Map<string, IdentityRegistration>} identities — address => registration
 * @property {Map<string, string>} githubToAddress — GitHub handle => address
 */

/**
 * Create an empty identity registry.
 * @returns {IdentityRegistry}
 */
export function createIdentityRegistry() {
  return {
    identities: new Map(),
    githubToAddress: new Map(),
  }
}

/**
 * Register an identity (called by the identity owner).
 * @param {IdentityRegistry} registry
 * @param {Object} params
 * @param {string} params.address
 * @param {string} params.githubHandle
 * @param {string} params.agentIdTokenId
 * @param {string} params.registrationTx
 * @returns {IdentityRegistration}
 */
export function registerIdentity(registry, params) {
  const registration = {
    address: params.address,
    githubHandle: params.githubHandle,
    agentIdTokenId: params.agentIdTokenId,
    registrationTx: params.registrationTx,
    registeredAt: Date.now(),
    active: true,
  }
  registry.identities.set(params.address, registration)
  registry.githubToAddress.set(params.githubHandle, params.address)
  return registration
}

/**
 * Verify that an address has an active ERC-8004 identity.
 * @param {IdentityRegistry} registry
 * @param {string} address
 * @returns {Object} { valid, registration }
 */
export function verifyIdentity(registry, address) {
  const registration = registry.identities.get(address)
  if (!registration || !registration.active) {
    return { valid: false, registration: null }
  }
  return { valid: true, registration }
}

/**
 * Look up an identity by GitHub handle.
 * @param {IdentityRegistry} registry
 * @param {string} githubHandle
 * @returns {Object} { valid, registration }
 */
export function verifyIdentityByGitHub(registry, githubHandle) {
  const address = registry.githubToAddress.get(githubHandle)
  if (!address) return { valid: false, registration: null }
  return verifyIdentity(registry, address)
}

/**
 * Tag a transaction with ERC-8004 identity context.
 * @param {Object} tx — { to, value, data, ... }
 * @param {IdentityRegistration} registration
 * @returns {Object} — tx with identity tag added
 */
export function tagTransaction(tx, registration) {
  return {
    ...tx,
    metadata: {
      ...(tx.metadata || {}),
      erc8004Identity: registration.address,
      githubHandle: registration.githubHandle,
      agentIdTokenId: registration.agentIdTokenId,
      taggedAt: Date.now(),
    },
  }
}
