/**
 * scripts/deploy.js — Deploy KorinEscrow to Celo mainnet.
 *
 * Run with: PRIVATE_KEY=<your_private_key> npx hardhat run scripts/deploy.js --network celoMainnet
 *
 * This script:
 *   1. Deploys KorinEscrow.sol to Celo mainnet
 *   2. Registers the evaluator (the deployer admin wallet)
 *
 * Costs are THREE SEPARATE expenses — do not confuse them:
 *   A. Deployment gas: native CELO to create the contract (one-time)
 *   B. Evaluator registration gas: native CELO to register the evaluator (one-time)
 *   C. Escrow deposit: native CELO sent with fundJob() — locked per job, released on verdict
 *
 * Only A and B happen during deployment. C happens per job when the employer funds it.
 */

import { ethers } from 'hardhat'

async function main() {
  const [deployer] = await ethers.getSigners()
  console.log('Deploying with:', deployer.address)

  // ---- A. Deploy KorinEscrow (deployment gas only) ----
  const KorinEscrow = await ethers.getContractFactory('KorinEscrow')
  const korinEscrow = await KorinEscrow.deploy()
  await korinEscrow.waitForDeployment()
  const contractAddress = await korinEscrow.getAddress()
  console.log('KorinEscrow deployed to:', contractAddress)

  // ---- B. Register evaluator (separate gas cost) ----
  // The evaluator is the same admin wallet that deployed the contract.
  const tx = await korinEscrow.registerEvaluator(deployer.address)
  await tx.wait()
  console.log('Evaluator registered:', deployer.address)

  console.log('\n--- Deployment complete ---')
  console.log('Contract address:', contractAddress)
  console.log('Owner/evaluator:', deployer.address)
  console.log('\nNext: set CONTRACT_ADDRESS in your frontend env, then fund jobs via fundJob().')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
