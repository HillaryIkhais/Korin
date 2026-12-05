/**
 * altana-session.js — Real Altana session management for KORIN.
 *
 * Replaces the in-memory wallet simulation with the Altana SDK. A person
 * (employer/maintainer) holds the admin key of a Celo smart wallet and
 * grants KORIN a scoped session: spend cap, allowed verifier/service
 * contracts, and expiry. All limits are enforced onchain by the wallet
 * contract — not by this frontend.
 *
 * Docs: https://docs.altana.network/sdk/grant-session
 *       https://docs.altana.network/sdk/revoke-session
 *       https://docs.celo.org/build/agents/altana
 *
 * @module altana-session
 */

import {
  createClient,
  CELO,
  CELO_SEPOLIA,
  signerFromPrivateKey,
  serializeSession,
  deserializeSession,
  getKeys,
  accountHasKey,
} from '@altananetwork/sdk'

// ---------------------------------------------------------------------------
// Chain config — Celo mainnet (42220). Use CELO_SEPOLIA for testnet demos.
// ---------------------------------------------------------------------------

export const CHAIN = CELO // switch to CELO_SEPOLIA for testnet
export const CHAIN_ID = 42220

/**
 * Create an Altana client configured for Celo.
 * @returns {import('@altananetwork/sdk').Client}
 */
export function createAltanaClient() {
  return createClient({ chains: [CHAIN] })
}

/**
 * Create an admin signer from a hex private key.
 * @param {string} privateKeyHex — 0x-prefixed hex private key
 * @returns {import('@altananetwork/sdk').Signer}
 */
export function createAdminSigner(privateKeyHex) {
  return signerFromPrivateKey(privateKeyHex)
}

/**
 * Grant KORIN a bounded session on the employer's Celo wallet.
 *
 * The session carries:
 *   - spend cap per token per day (bounds what KORIN can pay for verification)
 *   - expiry (session auto-expires; no onchain tx needed)
 *   - registration in the KeyStore (anyone can verify the key is valid)
 *
 * @param {Object} params
 * @param {import('@altananetwork/sdk').Client} params.client
 * @param {Object} params.wallet — Altana wallet object (from client.createWallet)
 * @param {import('@altananetwork/sdk').Signer} params.adminSigner — employer's admin key
 * @param {Object} params.permissions — { calls, spend }
 * @param {number} params.expiry — Unix epoch seconds
 * @param {boolean} [params.register=true] — register key in KeyStore
 * @returns {Promise<{ session, result: import('@altananetwork/sdk').GrantSessionResult }>}
 */
export async function grantKorinSession({ client, wallet, adminSigner, sessionSigner, permissions, expiry, register = true, feeToken, feeSpendLimit }) {
  const result = await client.grantSession({
    wallet,
    signer: adminSigner,
    ...(sessionSigner ? { sessionSigner } : {}),
    permissions,
    expiry,
    register,
    chainId: CHAIN_ID,
    ...(feeToken ? { feeToken } : {}),
    ...(feeSpendLimit !== undefined ? { feeSpendLimit } : {}),
  })

  if (result.status !== 'granted') {
    const failed = (result.legs || [])
      .filter((l) => l.status === 'FAILED')
      .map((l) => `${l.chainId}:${l.kind}:${l.reason || 'failed'}`)
      .join(', ')
    throw new Error(`Altana session grant failed: ${failed || result.status}`)
  }

  return { session: result, result }
}

/**
 * Revoke a KORIN session. After this call, the session's next execute
 * attempt reverts at validation on every chain. Cannot be reactivated.
 *
 * @param {Object} params
 * @param {import('@altananetwork/sdk').Client} params.client
 * @param {Object} params.wallet
 * @param {import('@altananetwork/sdk').Signer} params.adminSigner
 * @param {Object|string} params.session — Session object or public key hex
 * @returns {Promise<import('@altananetwork/sdk').RevokeSessionResult>}
 */
export async function revokeKorinSession({ client, wallet, adminSigner, session }) {
  const result = await client.revokeSession({
    wallet,
    signer: adminSigner,
    session,
    chainId: CHAIN_ID,
  })

  if (result.status !== 'revoked') {
    const failed = (result.legs || [])
      .filter((l) => l.status === 'FAILED')
      .map((l) => `${l.chainId}:${l.kind}:${l.reason || 'failed'}`)
      .join(', ')
    throw new Error(`Altana session revoke failed: ${failed || result.status}`)
  }

  return result
}

/**
 * Serialize a session for persistence (so the agent can use it across
 * process restarts).
 * @param {Object} session
 * @returns {string} JSON-serialized session
 */
export function persistSession(session) {
  return serializeSession(session)
}

/**
 * Restore a session from its serialized form.
 * @param {string} json
 * @returns {Object} session
 */
export function restoreSession(json) {
  return deserializeSession(json)
}

/**
 * Check whether a session public key is currently valid in the KeyStore.
 * Free, unlimited read — anyone can verify without trusting KORIN.
 * @param {Object} params
 * @param {import('@altananetwork/sdk').Client} params.client
 * @param {string} params.publicKey
 * @returns {Promise<{ valid: boolean }>}
 */
export async function isSessionKeyValid({ client, publicKey }) {
  const valid = await accountHasKey({ client, publicKey })
  return { valid }
}

/**
 * List all keys registered for a wallet's account.
 * @param {Object} params
 * @param {import('@altananetwork/sdk').Client} params.client
 * @param {string} params.walletAddress
 * @returns {Promise<Array<import('@altananetwork/sdk').AccountKey>>}
 */
export async function listWalletKeys({ client, walletAddress }) {
  return getKeys({ client, walletAddress })
}
