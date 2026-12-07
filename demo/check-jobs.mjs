import { createPublicClient, http, parseAbi } from 'viem';
import { celo } from 'viem/chains';

const publicClient = createPublicClient({
  chain: celo,
  transport: http('https://forno.celo.org'),
});

const KORIN_CONTRACT = '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const ESCROW_ABI = parseAbi([
  'function getJob(uint256 jobId) view returns (uint256 jobId, address employer, address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, bytes32 commitHash, string prUrl, uint8 status, uint64 deadline)',
  'function totalJobs() view returns (uint256)',
]);

async function main() {
  const totalJobs = await publicClient.readContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'totalJobs',
  });
  console.log('Total jobs:', totalJobs.toString());

  for (let i = 1n; i <= totalJobs; i++) {
    console.log(`\n--- Job ${i} ---`);
    const job = await publicClient.readContract({
      address: KORIN_CONTRACT,
      abi: ESCROW_ABI,
      functionName: 'getJob',
      args: [i],
    });
    console.log('Job ID:', job[0].toString());
    console.log('Employer:', job[1]);
    console.log('Agent:', job[2]);
    console.log('Evaluator:', job[3]);
    console.log('Amount:', job[4].toString(), 'wei');
    console.log('Workflow hash:', job[5]);
    console.log('Base commit:', job[6]);
    console.log('Commit hash:', job[7]);
    console.log('PR URL:', job[8]);
    const statusNames = ['open', 'in_progress', 'completed', 'disputed', 'refunded', 'paid'];
    console.log('Status:', job[9].toString(), '(' + statusNames[Number(job[9])] + ')');
    console.log('Deadline:', job[10].toString());
  }
}

main();
