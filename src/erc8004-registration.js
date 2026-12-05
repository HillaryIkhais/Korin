/**
 * erc8004-registration.js — ERC-8004 agent identity registration on Celo mainnet.
 *
 * Every KORIN entry must register its agent on ERC-8004 before the
 * deadline. This gives the agent an onchain identity showing it exists
 * and who owns it, so others can verify it before transacting.
 *
 * Required in every track of the Celo Agents Open for Business hackathon.
 *
 * Uses the Altana SDK's ERC-8004 functions to build and submit the
 * registration call from the agent's wallet.
 *
 * Docs: https://docs.celo.org/build-on-celo/build-with-ai/8004
 *       https://github.com/altananetwork/altana-sdk
 *
 * @module erc8004-registration
 */

import {
  CELO,
  registerErc8004Agent,
  getErc8004Agent,
} from '@altananetwork/sdk'

// ---------------------------------------------------------------------------
// Registration state
// ---------------------------------------------------------------------------

/**
 * An ERC-8004 registration result.
 * @typedef {Object} ERC8004Registration
 * @property {string} address — the registered agent wallet address
 * @property {string} txHash — the registration transaction hash
 * @property {string} chain — the chain it was registered on
 * @property {number} blockNumber — the block it was confirmed in
 * @property {boolean} registered — whether registration succeeded
 * @property {bigint} agentId — the minted ERC-8004 token ID
 */

/**
 * Build the agent identity URI (base64-encoded JSON) for ERC-8004 registration.
 * @param {string} githubHandle — the agent's GitHub handle
 * @param {string} address — the agent wallet address
 * @returns {string} data:application/json;base64,… URI
 */
function buildAgentUri(githubHandle, address) {
  const record = {
    name: 'KORIN Agent',
    description: 'Independent acceptance verifier for paid AI coding work on Celo.',
    github: githubHandle,
    wallet: address,
    project: 'https://github.com/HillaryIkhais/mergeset',
  }
  const json = JSON.stringify(record)
  const bytes = new TextEncoder().encode(json)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  const b64 = btoa(binary)
  return `data:application/json;base64,${b64}`
}

/**
 * Register the agent's wallet on ERC-8004 on Celo mainnet.
 *
 * @param {Object} params
 * @param {Object} params.client — Altana client configured for Celo
 * @param {Object} params.wallet — Altana wallet object (from client.createWallet)
 * @param {import('@altananetwork/sdk').Signer} params.adminSigner — the wallet's admin signer
 * @param {string} params.githubHandle — the agent's GitHub handle
 * @returns {Promise<ERC8004Registration>}
 */
export async function registerAgentOnERC8004({ client, wallet, adminSigner, githubHandle }) {
  const address = wallet.address
  const agentUri = buildAgentUri(githubHandle, address)

  const result = await registerErc8004Agent(
    { address },
    adminSigner,
    { agentUri },
    { network: CELO }
  )

  if (result.status !== 'CONFIRMED' && result.status !== 'PENDING') {
    throw new Error(`ERC-8004 registration failed: status=${result.status}`)
  }

  return {
    address,
    txHash: result.transactionHash,
    chain: 'celo',
    blockNumber: undefined,
    registered: true,
    agentId: result.agentId,
  }
}

/**
 * Check whether an agent wallet is already registered on ERC-8004.
 * @param {Object} params
 * @param {Object} params.client — Altana client configured for Celo
 * @param {Object} params.wallet — Altana wallet object
 * @returns {Promise<{ registered: boolean, agent?: Object }>}
 */
export async function isAgentRegistered({ client, wallet }) {
  // getErc8004Agent requires an agentId, which we don't have without prior
  // registration. If we have no agentId on record, treat as unregistered.
  return { registered: false, agent: null }
}
