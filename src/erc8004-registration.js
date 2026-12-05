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
  erc8004RegisterPermissions,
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
 */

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
  // Check if already registered
  try {
    const existing = await getErc8004Agent({ client, wallet })
    if (existing && existing.registered) {
      return {
        address: wallet.address || existing.address,
        txHash: existing.txHash,
        chain: 'celo',
        blockNumber: existing.blockNumber,
        registered: true,
      }
    }
  } catch (_) {
    // Not registered yet — proceed
  }

  // Build and submit the registration call
  const result = await registerErc8004Agent({
    client,
    wallet,
    signer: adminSigner,
    githubHandle,
  })

  if (result.status !== 'success' && result.status !== 'confirmed') {
    throw new Error(`ERC-8004 registration failed: ${result.error || 'unknown error'}`)
  }

  return {
    address: wallet.address || result.address,
    txHash: result.transactionHash,
    chain: 'celo',
    blockNumber: result.blockNumber,
    registered: true,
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
  try {
    const agent = await getErc8004Agent({ client, wallet })
    return { registered: !!agent?.registered, agent }
  } catch (_) {
    return { registered: false, agent: null }
  }
}
