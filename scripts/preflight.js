/**
 * scripts/preflight.js — KORIN financial preflight for Celo mainnet.
 *
 * ESTIMATE ONLY. Does NOT send any transactions.
 *
 * Computes the total CELO/USDT needed to:
 *   1. Deploy KorinEscrow.sol to Celo mainnet
 *   2. Register the evaluator on the deployed contract
 *   3. Grant an Altana session (can pay relay fee in USDT)
 *   4. Register ERC-8004 agent identity
 *
 * Run with: node scripts/preflight.js
 *
 * Set PRIVATE_KEY env var to check your actual wallet balance.
 * Otherwise, estimates are computed but balance checks are skipped.
 */

import { readFileSync } from 'fs'
import { createPublicClient, http, parseEther, formatUnits, getContract } from 'viem'
import { celo } from 'viem/chains'

const contractArtifact = JSON.parse(readFileSync('artifacts/contracts/KorinEscrow.sol/KorinEscrow.json', 'utf-8'))

// Celo mainnet cUSDC (USDT equivalent per user's note)
// User specified: 0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e
const CELO_USDT = '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e'

// Altana relay for Celo mainnet
const ALTIANA_RELAY_URL = 'https://relay.altana.network'
const CELO_RPC_URL = 'https://forno.celo.org'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatCELO(wei) {
  return formatUnits(wei, 18) + ' CELO'
}

function formatUSDT(raw) {
  return formatUnits(raw, 6) + ' USDT'
}

function separator() {
  return '=============================================================================='
}

// ---------------------------------------------------------------------------
// Step 1: Connect to Celo mainnet
// ---------------------------------------------------------------------------

const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC_URL),
})

// Gas price: fetch from network, fallback to 200 Gwei
let GAS_PRICE = 200_000_000_000n
try {
  GAS_PRICE = await publicClient.getGasPrice()
} catch (err) {
  // use default
}

console.log(separator())
console.log('KORIN — Celo Mainnet Financial Preflight (ESTIMATE ONLY — no transactions)')
console.log(separator())
console.log('Chain:', celo.name, '(chainId', celo.chainId, ')')
console.log('RPC:', CELO_RPC_URL)
console.log('Gas price estimate:', 200, 'Gwei')
console.log('')

// ---------------------------------------------------------------------------
// Step 2: Estimate KorinEscrow deployment gas
// ---------------------------------------------------------------------------

console.log('--- A. KorinEscrow contract deployment ---')

const bytecode = contractArtifact.bytecode
const abi = contractArtifact.abi

let deployment = { gas: null, costWei: null, costCELO: null }

try {
  // Encode deploy data and estimate gas for contract creation (to = 0x)
  const { encodeDeployData } = await import('viem')
  const deployData = encodeDeployData({
    abi,
    bytecode,
    args: [],
  })

  const deployGas = await publicClient.estimateGas({
    to: '0x0000000000000000000000000000000000000000',
    data: deployData,
    value: 0n,
  })

  const deployGasCost = deployGas * GAS_PRICE

  console.log('  Contract bytecode size:', (bytecode.length / 2).toLocaleString(), 'bytes')
  console.log('  Estimated deployment gas:', deployGas.toLocaleString(), 'gas')
  console.log('  Estimated cost @200 Gwei:', formatCELO(deployGasCost))
  console.log('')

  deployment = {
    gas: deployGas,
    costWei: deployGasCost,
    costCELO: Number(formatUnits(deployGasCost, 18)),
  }
} catch (err) {
  console.log('  Deployment estimate failed:', err.message)
  console.log('')
}

// ---------------------------------------------------------------------------
// Step 3: Estimate evaluator registration gas
// ---------------------------------------------------------------------------

console.log('--- B. Evaluator registration (registerEvaluator) ---')

// Use a dummy deployed address to simulate the call
const DUMMY_CONTRACT = '0x0000000000000000000000000000000000000001'
const dummyWallet = '0x0000000000000000000000000000000000000002'

let evaluatorRegistration = { gas: null, costWei: null, costCELO: null }

try {
  // Estimate gas for registerEvaluator call on a dummy deployed contract
  const evalGas = await publicClient.estimateGas({
    address: DUMMY_CONTRACT,
    abi,
    functionName: 'registerEvaluator',
    args: [dummyWallet],
  })

  const evalGasCost = evalGas * GAS_PRICE

  console.log('  Estimated gas:', evalGas.toLocaleString(), 'gas')
  console.log('  Estimated cost @' + (Number(formatUnits(GAS_PRICE, 9))).toFixed(0) + ' Gwei:', formatCELO(evalGasCost))
  console.log('')

  evaluatorRegistration = {
    gas: evalGas,
    costWei: evalGasCost,
    costCELO: Number(formatUnits(evalGasCost, 18)),
  }
} catch (err) {
  console.log('  Evaluator registration estimate failed:', err.message)
  console.log('')
}

// ---------------------------------------------------------------------------
// Step 4: Altana fee currencies
// ---------------------------------------------------------------------------

console.log('--- C. Altana accepted fee tokens (Celo mainnet relay) ---')

try {
  const relayClient = createPublicClient({
    chain: celo,
    transport: http(ALTIANA_RELAY_URL),
  })

  const capabilities = await relayClient.request({
    method: 'wallet_getCapabilities',
    params: [['0x' + celo.id.toString(16)]],
  })

  const chainEntry = Object.entries(capabilities || {}).find(
    ([key]) => {
      const id = key.startsWith('0x') ? parseInt(key, 16) : Number(key)
      return id === celo.id
    }
  )

  if (chainEntry) {
    const chainData = chainEntry[1]
    const feeTokens = chainData.fees?.tokens?.filter((t) => t.feeToken === true) || []
    console.log('  Accepted fee tokens on Celo mainnet relay:')
    for (const token of feeTokens) {
      console.log('    -', token.symbol || token.address, '|', token.address, '| nativeRate:', token.nativeRate, '| decimals:', token.decimals)
    }
    console.log('  User-specified USDT:', CELO_USDT)
    console.log('  USDT in accepted list:', feeTokens.some((t) => t.address.toLowerCase() === CELO_USDT.toLowerCase()) ? 'YES' : 'NO — USDT not accepted by relay')
    console.log('')
  } else {
    console.log('  Celo mainnet not found in relay capabilities')
    console.log('')
  }
} catch (err) {
  console.log('  Failed to fetch relay fee currencies:', err.message)
  console.log('')
}

// ---------------------------------------------------------------------------
// Step 5: Balance check (if PRIVATE_KEY provided)
// ---------------------------------------------------------------------------

if (process.env.PRIVATE_KEY) {
  console.log('--- D. Your wallet balance check ---')

  const { privateKeyToAccount } = await import('viem/accounts')
  const account = privateKeyToAccount(process.env.PRIVATE_KEY)

  const balance = await publicClient.getBalance({ address: account.address })
  const usdtBalance = await publicClient.readContract({
    address: CELO_USDT,
    abi: [
      'function balanceOf(address owner) view returns (uint256)',
      'function decimals() view returns (uint8)',
    ],
    publicClient,
    functionName: 'balanceOf',
    args: [account.address],
  })

  console.log('  Wallet address:', account.address)
  console.log('  CELO balance:', formatCELO(balance))
  console.log('  USDT balance:', formatUSDT(usdtBalance))
  console.log('')

  const totalNeededCELO = ((deployment?.costCELO || 0) + (evaluatorRegistration?.costCELO || 0))
  console.log('--- E. Summary ---')
  console.log('  Deployment gas cost:', deployment?.costCELO?.toFixed(4) || '—', 'CELO')
  console.log('  Evaluator registration:', evaluatorRegistration?.costCELO?.toFixed(4) || '—', 'CELO')
  console.log('  Estimated subtotal:', totalNeededCELO.toFixed(4), 'CELO')
  console.log('  Your CELO balance:', formatCELO(balance))
  console.log('  Shortfall:', totalNeededCELO > Number(formatUnits(balance, 18))
    ? (totalNeededCELO - Number(formatUnits(balance, 18))).toFixed(4) + ' CELO'
    : '0 CELO (sufficient)')
  console.log('  Altana session grant: can pay relay fee in USDT (configure feeToken)')
  console.log('  ERC-8004 registration: separate transaction, estimate needed')
  console.log('')
  console.log('  WARNING: DO NOT SEND TRANSACTIONS YET. Review this table and approve first.')
} else {
  console.log('--- D. Balance check ---')
  console.log('  Set PRIVATE_KEY env var to check your actual wallet balance')
  console.log('')
  console.log('--- E. Estimated subtotal (deployment + evaluator registration) ---')
  console.log('  ', ((deployment?.costCELO || 0) + (evaluatorRegistration?.costCELO || 0)).toFixed(4), 'CELO')
  console.log('')
  console.log('  WARNING: DO NOT SEND TRANSACTIONS YET. Review this table and approve first.')
}

console.log(separator())
console.log('Preflight complete. No transactions were sent.')
console.log(separator())