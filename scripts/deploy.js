/**
 * scripts/deploy.js — Deploy KorinEscrow.sol to Celo mainnet.
 *
 * ESTIMATE FIRST: reads the deployer balance and deployment gas cost,
 * prints both, and only deploys if the balance covers cost + 20% buffer.
 *
 * Run with: PRIVATE_KEY=<your_private_key> npx hardhat run scripts/deploy.js --network celoMainnet
 *
 * Does NOT send any transaction unless the balance check passes.
 */

import { createPublicClient, createWalletClient, http, formatUnits } from 'viem'
import { celo } from 'viem/chains'
import { readFileSync } from 'fs'
import { privateKeyToAccount } from 'viem/accounts'

const contractArtifact = JSON.parse(readFileSync('artifacts/contracts/KorinEscrow.sol/KorinEscrow.json', 'utf-8'))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatCELO(wei) {
  return formatUnits(wei, 18) + ' CELO'
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const publicClient = createPublicClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
  })

  // Read deployer private key from env
  const privateKey = process.env.PRIVATE_KEY || process.env.EMPLOYER_ADMIN_PRIVATE_KEY
  if (!privateKey) {
    console.error('ERROR: PRIVATE_KEY (or EMPLOYER_ADMIN_PRIVATE_KEY) environment variable not set.')
    console.error('  Example: PRIVATE_KEY=0x... npx hardhat run scripts/deploy.js --network celoMainnet')
    console.error('  Or: export PRIVATE_KEY=$(grep EMPLOYER_ADMIN_PRIVATE_KEY .env | cut -d= -f2)')
    process.exit(1)
  }

  const deployer = privateKeyToAccount(privateKey)

  console.log('Deployer address:', deployer.address)
  console.log('Chain: Celo mainnet (chainId 42220)')
  console.log('')

  // Check deployer balance
  const balance = await publicClient.getBalance({ address: deployer.address })
  const balanceCELO = Number(formatUnits(balance, 18))
  console.log('Deployer CELO balance:', formatCELO(balance))
  console.log('')

  // Get current gas price
  const gasPrice = await publicClient.getGasPrice()
  const gasPriceGwei = Number(formatUnits(gasPrice, 9))
  console.log('Current gas price:', gasPriceGwei.toFixed(2), 'Gwei')
  console.log('')

  // Estimate deployment gas
  console.log('Estimating deployment gas for KorinEscrow.sol...')
  const bytecode = contractArtifact.bytecode
  const deployGas = await publicClient.estimateGas({
    to: '0x0000000000000000000000000000000000000000',
    data: bytecode,
  })

  const deployGasCost = deployGas * gasPrice
  const deployGasCostCELO = Number(formatUnits(deployGasCost, 18))
  const totalNeeded = deployGasCost * 120n / 100n  // 20% safety buffer
  const totalNeededCELO = Number(formatUnits(totalNeeded, 18))

  console.log('Contract bytecode size:', (bytecode.length / 2).toLocaleString(), 'bytes')
  console.log('Estimated deployment gas:', deployGas.toLocaleString(), 'gas')
  console.log('Estimated deployment cost:', formatCELO(deployGasCost))
  console.log('Estimated cost + 20% safety buffer:', formatCELO(totalNeeded))
  console.log('')

  // Check if balance covers it
  if (balance < totalNeeded) {
    console.error('ERROR: Insufficient balance for deployment.')
    console.error('  Your balance:', balanceCELO.toFixed(6), 'CELO')
    console.error('  Needed (deployment + 20% buffer):', totalNeededCELO.toFixed(6), 'CELO')
    console.error('  Shortfall:', formatCELO(totalNeeded - balance))
    console.error('')
    console.error('Fund the deployer wallet with at least', totalNeededCELO.toFixed(6), 'CELO on Celo mainnet (chainId 42220).')
    console.error('')
    console.error('No transaction was sent.')
    process.exit(1)
  }

  console.log('Balance check passed. Deploying...')
  console.log('')

  // Deploy
  const walletClient = createWalletClient({
    account: deployer,
    chain: celo,
    transport: http('https://forno.celo.org'),
  })

  const hash = await walletClient.deployContract({
    abi: contractArtifact.abi,
    bytecode: contractArtifact.bytecode,
    args: [],
  })

  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  const contractAddress = receipt.contractAddress

  if (!contractAddress) {
    console.error('ERROR: Deployment transaction did not produce a contract address.')
    console.error('  Transaction hash:', hash)
    process.exit(1)
  }

  const actualGasCost = receipt.gasUsed * gasPrice

  console.log('')
  console.log('═════════════════════════════════════════════════════════════════════════════')
  console.log('DEPLOYMENT SUCCESSFUL')
  console.log('═════════════════════════════════════════════════════════════════════════════')
  console.log('Contract address:', contractAddress)
  console.log('Deployer/owner address:', deployer.address)
  console.log('Transaction hash:', hash)
  console.log('Gas used:', receipt.gasUsed.toLocaleString(), 'gas')
  console.log('Actual CELO spent:', formatCELO(actualGasCost))
  console.log('')
  console.log('Next step: Add this to your frontend .env:')
  console.log('  VITE_CONTRACT_ADDRESS=' + contractAddress)
  console.log('')
  console.log('No further transactions sent.')
}

main().catch((error) => {
  console.error('Deployment failed:', error)
  process.exit(1)
})