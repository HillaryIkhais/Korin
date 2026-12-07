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
// Must be configured via ERC8004_REGISTRY_ADDRESS env var — there is no
// default placeholder. Verify the correct address at:
// https://docs.celo.org/build-on-celo/build-with-ai/8004
const ERC8004_REGISTRY_ADDRESS = process.env.ERC8004_REGISTRY_ADDRESS;

if (!ERC8004_REGISTRY_ADDRESS) {
  console.warn(
    'WARNING: ERC8004_REGISTRY_ADDRESS not set. ERC-8004 registration will be unavailable.\n'
    + 'Set it to the Celo mainnet ERC-8004 registry contract address.'
  );
}

const ERC8004_REGISTRY_ABI = parseAbi([
  'function register(string calldata agentURI) external returns (uint256)',
  'function agents(address) external view returns (uint256, bool)',
  'event Registered(address indexed agent, uint256 indexed tokenId)',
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

  if (!ERC8004_REGISTRY_ADDRESS) {
    throw new Error(
      'ERC-8004 registration unavailable: ERC8004_REGISTRY_ADDRESS env var not set'
    )
  }

  const address = walletClient.account.address
  const agentUri = buildAgentUri(githubHandle, address)

  const publicClient = createPublicClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
  })

  // Check if already registered
  try {
    const [agentId, isRegistered] = await publicClient.readContract({
      address: ERC8004_REGISTRY_ADDRESS,
      abi: ERC8004_REGISTRY_ABI,
      functionName: 'agents',
      args: [address],
    })
    if (isRegistered) {
      return {
        address,
        txHash: null,
        chain: 'celo',
        blockNumber: undefined,
        registered: true,
        agentId,
      }
    }
  } catch (err) {
    // Contract may not be deployed at this address — continue to attempt registration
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
      if (parsed.eventName === 'Registered' && parsed.args.agent.toLowerCase() === address.toLowerCase()) {
        agentId = parsed.args.tokenId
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
  if (!ERC8004_REGISTRY_ADDRESS) {
    return { registered: false, agentId: undefined }
  }

  try {
    const [agentId, isRegistered] = await publicClient.readContract({
      address: ERC8004_REGISTRY_ADDRESS,
      abi: ERC8004_REGISTRY_ABI,
      functionName: 'agents',
      args: [address],
    })
    return { registered: isRegistered, agentId }
  } catch (err) {
    return { registered: false, agentId: undefined }
  }
}
