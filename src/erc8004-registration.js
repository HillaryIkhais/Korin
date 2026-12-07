/**
 * erc8004-registration.js — ERC-8004 agent identity registration on Celo mainnet.
 *
 * Every KORIN entry must register its agent on ERC-8004 before the
 * deadline. This gives the agent an onchain identity showing it exists
 * and who owns it, so others can verify it before transacting.
 *
 * Required in every track of the Celo Agents Open for Business hackathon.
 *
 * Uses viem to interact directly with the ERC-8004 registry contract on
 * Celo mainnet — no Altana SDK dependency.
 *
 * Docs: https://docs.celo.org/build-on-celo/build-with-ai/8004
 *       https://eips.ethereum.org/EIPS/eip-8004
 *
 * @module erc8004-registration
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  decodeEventLog,
} from 'viem'
import { celo } from 'viem/chains'

// ERC-8004 Registry contract on Celo mainnet.
// Official address from Celo docs: https://docs.celo.org/build-on-celo/build-with-ai/8004
const ERC8004_REGISTRY_ADDRESS = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';

// ERC-8004 Registry ABI — matches the official Celo contract.
// register(string agentURI) mints an identity NFT to the caller.
// Registered(uint256 indexed agentId, string agentURI, address indexed owner) event.
const ERC8004_REGISTRY_ABI = parseAbi([
  'function register(string calldata agentURI) external returns (uint256)',
  'function balanceOf(address owner) external view returns (uint256)',
  'function ownerOf(uint256 tokenId) external view returns (address)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
])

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
    project: 'https://github.com/HillaryIkhais/Korin',
    service: 'https://github.com/HillaryIkhais/Korin',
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
 * Register the agent's wallet on ERC-8004 on Celo mainnet using viem.
 *
 * @param {Object} params
 * @param {Object} params.walletClient — viem wallet client with the agent's account
 * @param {string} params.githubHandle — the agent's GitHub handle
 * @returns {Promise<ERC8004Registration>}
 */
export async function registerAgentOnERC8004({ walletClient, githubHandle }) {
  if (!walletClient) {
    throw new Error('ERC-8004 registration requires a wallet client')
  }

  const address = walletClient.account.address
  const agentUri = buildAgentUri(githubHandle, address)

  const publicClient = createPublicClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
  })

  // Check if already registered via ERC-721 balanceOf
  try {
    const balance = await publicClient.readContract({
      address: ERC8004_REGISTRY_ADDRESS,
      abi: ERC8004_REGISTRY_ABI,
      functionName: 'balanceOf',
      args: [address],
    })
    if (balance > 0n) {
      // Already registered — find the agentId via ownerOf lookup
      // Check the first token ID (0) — if it's owned by this address, that's the ID
      try {
        const owner = await publicClient.readContract({
          address: ERC8004_REGISTRY_ADDRESS,
          abi: ERC8004_REGISTRY_ABI,
          functionName: 'ownerOf',
          args: [0n],
        })
        if (owner.toLowerCase() === address.toLowerCase()) {
          return {
            address,
            txHash: null,
            chain: 'celo',
            blockNumber: undefined,
            registered: true,
            agentId: 0n,
          }
        }
      } catch {
        // Token 0 not owned by this address; registration exists but ID unknown
        return {
          address,
          txHash: null,
          chain: 'celo',
          blockNumber: undefined,
          registered: true,
          agentId: null,
        }
      }
    }
  } catch (err) {
    console.warn('Could not check existing registration:', err.message)
  }

  const hash = await walletClient.writeContract({
    address: ERC8004_REGISTRY_ADDRESS,
    abi: ERC8004_REGISTRY_ABI,
    functionName: 'register',
    args: [agentUri],
  })

  const receipt = await publicClient.waitForTransactionReceipt({ hash })

  // Extract agentId from the Registered event
  let agentId = null
  for (const log of receipt.logs) {
    try {
      const parsed = publicClient.decodeEventLog({
        abi: ERC8004_REGISTRY_ABI,
        eventName: 'Registered',
        data: log.data,
        topics: log.topics,
      })
      if (parsed.eventName === 'Registered' && parsed.args.owner.toLowerCase() === address.toLowerCase()) {
        agentId = parsed.args.agentId
      }
    } catch {
      // Not a Registered event, skip
    }
  }

  return {
    address,
    txHash: hash,
    chain: 'celo',
    blockNumber: receipt.blockNumber,
    registered: receipt.status === 'success',
    agentId,
  }
}

/**
 * Check whether an agent wallet is already registered on ERC-8004.
 * @param {Object} params
 * @param {Object} params.publicClient — viem public client
 * @param {string} params.address — the agent wallet address
 * @returns {Promise<{ registered: boolean, agentId?: bigint }>}
 */
export async function isAgentRegistered({ publicClient, address }) {
  try {
    const balance = await publicClient.readContract({
      address: ERC8004_REGISTRY_ADDRESS,
      abi: ERC8004_REGISTRY_ABI,
      functionName: 'balanceOf',
      args: [address],
    })
    return { registered: balance > 0n, agentId: balance > 0n ? 0n : undefined }
  } catch (err) {
    return { registered: false, agentId: undefined }
  }
}
