import { createPublicClient, createWalletClient, http, parseAbi, parseEther } from 'viem';
import { celo } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

const OWNER_PRIVATE_KEY = '0xfef1c5d6d4c2983ca4cf26e03aeb4b145432610572017e0736727f095f6de698';
const KORIN_CONTRACT = '0x30457fbcbb1a7023a540d48d93c6a6101b468ba4';

const publicClient = createPublicClient({
  chain: celo,
  transport: http('https://forno.celo.org'),
});

const ESCROW_ABI = parseAbi([
  'function owner() view returns (address)',
  'function evaluatorRegistered(address) view returns (bool)',
  'function fundJob(address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline) external payable returns (uint256 jobId)',
  'function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external',
  'function recordVerdictAndSettle(uint256 jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun) external',
  'function getJob(uint256 jobId) view returns (uint256 jobId, address employer, address agent, address evaluator, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, bytes32 commitHash, string prUrl, uint8 status, uint64 deadline)',
  'function totalJobs() view returns (uint256)',
]);

const EVENT_ABI = parseAbi([
  'event JobFunded(uint256 jobId, address employer, address agent, uint256 amount, bytes32 workflowHash, bytes32 baseCommit, uint64 deadline)',
  'event PaymentReleased(uint256 jobId, address agent, uint256 amount, bytes32 commitHash)',
]);

async function main() {
  const owner = privateKeyToAccount(OWNER_PRIVATE_KEY);
  console.log('KORIN End-to-End Demo');
  console.log('======================');
  console.log('Owner:', owner.address);

  const walletClient = createWalletClient({
    chain: celo,
    transport: http('https://forno.celo.org'),
    account: owner,
  });

  // Verify contract state
  const isEval = await publicClient.readContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'evaluatorRegistered',
    args: [owner.address],
  });
  console.log('Evaluator registered:', isEval);

  // Step 1: Fund a job
  console.log('\n--- Step 1: Fund Job ---');
  const workflowHash = '0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
  const baseCommit = '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
  const amount = parseEther('0.01');
  const deadline = Math.floor(Date.now() / 1000) + 7 * 86400;

  const fundHash = await walletClient.writeContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'fundJob',
    args: [owner.address, owner.address, amount, workflowHash, baseCommit, deadline],
    value: amount,
  });

  const fundReceipt = await publicClient.waitForTransactionReceipt({ hash: fundHash, timeout: 60000 });
  console.log('Fund confirmed at block:', fundReceipt.blockNumber);

  // Extract jobId from JobFunded event
  let jobId = null;
  for (const log of fundReceipt.logs) {
    try {
      const parsed = publicClient.decodeEventLog({
        abi: EVENT_ABI,
        eventName: 'JobFunded',
        data: log.data,
        topics: log.topics,
      });
      if (parsed.eventName === 'JobFunded') {
        jobId = parsed.args.jobId;
        console.log('Job ID:', jobId.toString());
        console.log('Funded amount:', parsed.args.amount.toString(), 'wei');
      }
    } catch {}
  }

  if (!jobId) {
    const tj = await publicClient.readContract({
      address: KORIN_CONTRACT,
      abi: ESCROW_ABI,
      functionName: 'totalJobs',
    });
    jobId = tj;
    console.log('Using totalJobs as jobId:', jobId.toString());
  }

  // Step 2: Submit commit
  console.log('\n--- Step 2: Submit Commit ---');
  const commitHash = '0xc3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3';
  const prUrl = 'https://github.com/HillaryIkhais/Korin/pull/1';

  const submitHash = await walletClient.writeContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'submitCommit',
    args: [jobId, commitHash, prUrl],
  });

  await publicClient.waitForTransactionReceipt({ hash: submitHash, timeout: 60000 });
  console.log('Submit confirmed');

  // Step 3: Record verdict and settle
  console.log('\n--- Step 3: Record Verdict and Settle ---');
  const workflowHashObserved = workflowHash; // workflow not tampered
  const testsPassed = 1n;
  const testsRun = 1n;

  const settleHash = await walletClient.writeContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'recordVerdictAndSettle',
    args: [jobId, workflowHashObserved, testsPassed, testsRun],
  });

  const settleReceipt = await publicClient.waitForTransactionReceipt({ hash: settleHash, timeout: 60000 });
  console.log('Settle confirmed at block:', settleReceipt.blockNumber);

  // Extract PaymentReleased event
  let paymentReleased = false;
  for (const log of settleReceipt.logs) {
    try {
      const parsed = publicClient.decodeEventLog({
        abi: EVENT_ABI,
        eventName: 'PaymentReleased',
        data: log.data,
        topics: log.topics,
      });
      if (parsed.eventName === 'PaymentReleased') {
        paymentReleased = true;
        console.log('Payment Released! Agent:', parsed.args.agent);
        console.log('Amount:', parsed.args.amount.toString(), 'wei');
        console.log('Commit:', parsed.args.commitHash);
      }
    } catch {}
  }

  if (!paymentReleased) {
    console.log('WARNING: PaymentReleased event not found in logs');
  }

  // Verify final job state
  console.log('\n--- Final Job State ---');
  const job = await publicClient.readContract({
    address: KORIN_CONTRACT,
    abi: ESCROW_ABI,
    functionName: 'getJob',
    args: [jobId],
  });
  console.log('Job ID:', job[0].toString());
  console.log('Employer:', job[1]);
  console.log('Agent:', job[2]);
  console.log('Evaluator:', job[3]);
  console.log('Amount (remaining):', job[4].toString(), 'wei');
  console.log('Workflow hash:', job[5]);
  console.log('Base commit:', job[6]);
  console.log('Commit hash:', job[7]);
  console.log('PR URL:', job[8]);
  console.log('Status (0=open,1=in_progress,2=completed,3=disputed,4=refunded,5=paid):', job[9].toString());
  console.log('Deadline:', job[10].toString());

  console.log('\n=== KORIN End-to-End Demo Complete ===');
  console.log('Settlement tx:', settleHash);
  console.log('Payment released:', paymentReleased);
}

main();
