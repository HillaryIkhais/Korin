import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { celo } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const EVALUATOR_PRIVATE_KEY = '0xfef1c5d6d4c2983ca4cf26e03aeb4b145432610572017e0736727f095f6de698';
const ERC8004_REGISTRY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';

const publicClient = createPublicClient({
  chain: celo,
  transport: http('https://forno.celo.org'),
});

const ERC8004_ABI = parseAbi([
  'function register(string calldata agentURI) external returns (uint256)',
  'function balanceOf(address owner) external view returns (uint256)',
  'function ownerOf(uint256 tokenId) external view returns (address)',
  'event Registered(uint256 indexed agentId, string agentURI, address indexed owner)',
]);

async function main() {
  const evaluator = privateKeyToAccount(EVALUATOR_PRIVATE_KEY);
  console.log('Evaluator:', evaluator.address);

  // Try a simple plain URL instead of data: URI
  const agentUri = 'https://github.com/HillaryIkhais/Korin';
  console.log('Using URI:', agentUri);

  const walletClient = createWalletClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
    account: evaluator,
  });

  console.log('Sending register() transaction...');
  try {
    const hash = await walletClient.writeContract({
      address: ERC8004_REGISTRY,
      abi: ERC8004_ABI,
      functionName: 'register',
      args: [agentUri],
    });

    console.log('Transaction hash:', hash);

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log('Transaction confirmed! Block:', receipt.blockNumber);
    console.log('Status:', receipt.status);

    // Extract agentId from Registered event
    let agentId = null;
    for (const log of receipt.logs) {
      try {
        const parsed = publicClient.decodeEventLog({
          abi: ERC8004_ABI,
          eventName: 'Registered',
          data: log.data,
          topics: log.topics,
        });
        if (parsed.eventName === 'Registered' && parsed.args.owner.toLowerCase() === evaluator.address.toLowerCase()) {
          agentId = parsed.args.agentId;
        }
      } catch {
        // skip
      }
    }

    console.log('ERC-8004 agentId:', agentId?.toString() || 'not found');
    console.log('Owner:', evaluator.address);

    // Verify
    const newBalance = await publicClient.readContract({
      address: ERC8004_REGISTRY,
      abi: ERC8004_ABI,
      functionName: 'balanceOf',
      args: [evaluator.address],
    });
    console.log('Verified balance:', newBalance.toString());
  } catch (err) {
    console.error('Registration failed:', err.message);
    console.error('Short:', err.shortMessage);
  }
}

main();
