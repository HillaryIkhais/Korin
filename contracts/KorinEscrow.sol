// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title KorinEscrow
 * @dev ERC-8183-style job escrow for KORIN with acceptance-workflow pinning.
 *
 * The invariant this contract exists to enforce:
 *
 *   A payment is released ONLY if an independent evaluator reports that
 *   (a) the acceptance workflow that ran is byte-identical to the one the
 *       employer pinned at funding time, and
 *   (b) every acceptance test passed against the exact commit submitted.
 *
 * The workflow hash is pinned onchain by the employer when the job is
 * funded. The agent cannot change it. If the agent rewrites the test that
 * judges its work, the hash the evaluator submits no longer matches the
 * pinned hash and the release is rejected — not by a policy document, but by
 * the contract.
 *
 * Roles:
 *   employer  — funds the job, pins the workflow hash, may refund
 *   agent     — submits a commit
 *   evaluator — an independent CI runner that reports the verdict
 *
 * Money is held by this contract and paid out on release.
 */
contract KorinEscrow {
    enum JobStatus { Funded, Submitted, Released, Refunded }

    struct Job {
        uint256 id;
        address employer;
        address agent;
        address evaluator;
        uint256 amount;
        bytes32 workflowHash; // pinned at funding time
        bytes32 baseCommit;
        string prUrl;
        bytes32 commitHash; // exact commit the agent submitted
        JobStatus status;
        uint64 deadline;
        uint256 releasedAt;
    }

    address public owner;
    uint256 public nextJobId = 1;
    uint256 public totalJobs;

    mapping(uint256 => Job) public jobs;
    mapping(address => bool) public evaluatorRegistered;
    address[] public evaluators;

    event JobFunded(
        uint256 indexed jobId,
        address indexed employer,
        address indexed agent,
        uint256 amount,
        bytes32 workflowHash,
        bytes32 baseCommit,
        uint64 deadline
    );
    event SubmissionRecorded(uint256 indexed jobId, address indexed agent, bytes32 commitHash, string prUrl);
    event VerdictRecorded(uint256 indexed jobId, bytes32 workflowHashObserved, uint256 testsPassed, uint256 testsRun);
    event PaymentReleased(uint256 indexed jobId, address indexed agent, uint256 amount, bytes32 commitHash);
    event Refunded(uint256 indexed jobId, address indexed employer, uint256 amount, string reason);

    error NotOwner();
    error NotEmployer();
    error NotAgent();
    error NotEvaluator();
    error BadStatus();
    error InvalidAmount();
    error EvaluatorNotRegistered();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    receive() external payable {}

    // -----------------------------------------------------------------------
    // Evaluator registry
    // -----------------------------------------------------------------------

    function registerEvaluator(address evaluator) external onlyOwner {
        require(evaluator != address(0), "INVALID: evaluator zero address");
        require(!evaluatorRegistered[evaluator], "INVALID: evaluator already registered");
        evaluatorRegistered[evaluator] = true;
        evaluators.push(evaluator);
    }

    function isEvaluator(address evaluator) external view returns (bool) {
        return evaluatorRegistered[evaluator];
    }

    // -----------------------------------------------------------------------
    // Fund a job — pins the acceptance workflow hash onchain
    // -----------------------------------------------------------------------

    function fundJob(
        address agent,
        address evaluator,
        uint256 amount,
        bytes32 workflowHash,
        bytes32 baseCommit,
        uint64 deadline
    ) external payable onlyOwner returns (uint256 jobId) {
        require(amount > 0, "INVALID: amount must be > 0");
        require(agent != address(0), "INVALID: agent zero address");
        require(evaluatorRegistered[evaluator], "INVALID: evaluator not registered");
        require(workflowHash != bytes32(0), "INVALID: workflow hash must be set");
        require(msg.value == amount, "INVALID: msg.value must equal amount");

        jobId = nextJobId++;
        jobs[jobId] = Job({
            id: jobId,
            employer: msg.sender,
            agent: agent,
            evaluator: evaluator,
            amount: amount,
            workflowHash: workflowHash,
            baseCommit: baseCommit,
            prUrl: "",
            commitHash: bytes32(0),
            status: JobStatus.Funded,
            deadline: deadline,
            releasedAt: 0
        });
        totalJobs++;

        emit JobFunded(jobId, msg.sender, agent, amount, workflowHash, baseCommit, deadline);
    }

    // -----------------------------------------------------------------------
    // Agent submits a commit
    // -----------------------------------------------------------------------

    function submitCommit(uint256 jobId, bytes32 commitHash, string calldata prUrl) external {
        Job storage job = jobs[jobId];
        if (job.id == 0) revert BadStatus();
        if (msg.sender != job.agent) revert NotAgent();
        if (job.status != JobStatus.Funded && job.status != JobStatus.Submitted) revert BadStatus();

        job.commitHash = commitHash;
        job.prUrl = prUrl;
        job.status = JobStatus.Submitted;

        emit SubmissionRecorded(jobId, msg.sender, commitHash, prUrl);
    }

    // -----------------------------------------------------------------------
    // Independent evaluator reports the verdict
    // -----------------------------------------------------------------------

    /**
     * @notice Report the CI verdict and release payment if — and only if —
     * the workflow that ran is identical to the pinned workflow and every
     * acceptance test passed.
     *
     * @param jobId         the job
     * @param workflowHashObserved SHA-256 of the workflow file that actually ran
     * @param testsPassed   number of acceptance tests that passed
     * @param testsRun      number of acceptance tests executed
     */
    function recordVerdictAndSettle(
        uint256 jobId,
        bytes32 workflowHashObserved,
        uint256 testsPassed,
        uint256 testsRun
    ) external {
        Job storage job = jobs[jobId];
        if (job.id == 0) revert BadStatus();
        if (msg.sender != job.evaluator) revert NotEvaluator();
        if (job.status != JobStatus.Submitted) revert BadStatus();

        emit VerdictRecorded(jobId, workflowHashObserved, testsPassed, testsRun);

        // The whole point: the workflow that judged the work must be the one
        // the employer pinned. If it differs, no payment moves.
        require(
            workflowHashObserved == job.workflowHash,
            "WORKFLOW_TAMPERED: acceptance workflow differs from the pinned hash"
        );
        require(testsRun > 0, "CI_FAILED: no acceptance tests were executed");
        require(
            testsPassed == testsRun,
            "CI_FAILED: not every acceptance test passed"
        );

        job.status = JobStatus.Released;
        job.releasedAt = uint64(block.timestamp);

        uint256 amount = job.amount;
        address agent = job.agent;
        bytes32 commitHash = job.commitHash;

        // Mark released before the transfer so a re-entrant call cannot
        // double-spend the escrow.
        job.amount = 0;

        (bool sent,) = agent.call{value: amount}("");
        require(sent, "TRANSFER_FAILED: could not pay the agent");

        emit PaymentReleased(jobId, agent, amount, commitHash);
    }

    // -----------------------------------------------------------------------
    // Refund
    // -----------------------------------------------------------------------

    function refund(uint256 jobId, string calldata reason) external {
        Job storage job = jobs[jobId];
        if (job.id == 0) revert BadStatus();
        if (msg.sender != job.employer && msg.sender != job.agent && msg.sender != owner) {
            revert NotEmployer();
        }
        if (job.status == JobStatus.Released || job.status == JobStatus.Refunded) revert BadStatus();

        uint256 amount = job.amount;
        address employer = job.employer;
        job.status = JobStatus.Refunded;
        job.amount = 0;

        (bool sent,) = employer.call{value: amount}("");
        require(sent, "TRANSFER_FAILED: could not refund the employer");

        emit Refunded(jobId, employer, amount, reason);
    }

    // -----------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------

    function getJob(uint256 jobId)
        external
        view
        returns (
            uint256 id,
            address employer,
            address agent,
            address evaluator,
            uint256 amount,
            bytes32 workflowHash,
            bytes32 baseCommit,
            bytes32 commitHash,
            string memory prUrl,
            uint8 status,
            uint64 deadline
        )
    {
        Job storage j = jobs[jobId];
        return (
            j.id,
            j.employer,
            j.agent,
            j.evaluator,
            j.amount,
            j.workflowHash,
            j.baseCommit,
            j.commitHash,
            j.prUrl,
            uint8(j.status),
            j.deadline
        );
    }
}
