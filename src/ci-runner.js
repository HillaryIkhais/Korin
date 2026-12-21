/**
 * ci-runner.js — Real CI test execution in an isolated Docker sandbox.
 *
 * The evaluator clones the exact submitted commit into a temporary
 * worktree on the host (git operations only — git never executes code
 * from the repository), then runs the employer-pinned acceptance tests
 * INSIDE a locked-down container:
 *
 *   - --network=none      : the submitted code cannot phone home
 *   - read-only rootfs    : nothing outside the mounted work dir is writable
 *   - memory/CPU/pids caps: no fork bombs, no host resource starvation
 *   - no secrets mounted  : signing keys are unreachable from the sandbox
 *   - no npm install      : untrusted install scripts can never run
 *
 * SECURITY: every external command is executed with execFileSync and an
 * argument array — user-controlled values (repo URL, commit SHA, test
 * paths) are NEVER interpolated into a shell string. Inputs are validated
 * against strict patterns before use (defense in depth).
 *
 * FAIL-CLOSED: if Docker is unavailable or the sandbox cannot start,
 * evaluation refuses. Submitted code is never executed on the host as a
 * fallback.
 *
 * Pure Node.js — no external dependencies beyond the standard library.
 */

import { execFileSync } from 'child_process';
import { mkdtemp, rm, access } from 'fs/promises';
import { existsSync } from 'fs';
import { join, resolve, relative, isAbsolute } from 'path';
import { tmpdir } from 'os';

/** Default container image used for acceptance test execution. */
export const SANDBOX_IMAGE = process.env.KORIN_SANDBOX_IMAGE || 'node:22-bookworm';

/** Label applied to every KORIN sandbox container (used for cleanup). */
const SANDBOX_LABEL = 'korin.sandbox';

/** Hard limits for a single sandbox run. */
const SANDBOX_LIMITS = Object.freeze({
  memory: '1g',
  cpus: '1',
  pidsLimit: '512',
  timeoutMs: 180000,
});

// ---------------------------------------------------------------------------
// Input validation — strict allowlists, not denylists.
// ---------------------------------------------------------------------------

/** https://github.com/owner/name(.git) — nothing else reaches a subprocess. */
const REPO_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;
/** Full 40-char git SHA-1. */
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
/** Relative path inside the repo: no leading slash, no "..", no shell chars. */
const TEST_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * Validate every external input before it can reach a subprocess.
 * Throws with a precise reason — callers must treat a throw as a refusal.
 * @param {string} repoUrl
 * @param {string} commitSha
 * @param {string[]} acceptanceTests
 */
export function validateRunnerInputs(repoUrl, commitSha, acceptanceTests) {
  if (typeof repoUrl !== 'string' || !REPO_URL_RE.test(repoUrl)) {
    throw new Error(`sandbox_refused: repoUrl is not an allowed GitHub URL: ${String(repoUrl).slice(0, 120)}`);
  }
  if (typeof commitSha !== 'string' || !COMMIT_SHA_RE.test(commitSha)) {
    throw new Error(`sandbox_refused: commitSha is not a 40-char lowercase hex SHA: ${String(commitSha).slice(0, 120)}`);
  }
  if (!Array.isArray(acceptanceTests) || acceptanceTests.length === 0) {
    throw new Error('sandbox_refused: no acceptance tests pinned');
  }
  for (const t of acceptanceTests) {
    if (typeof t !== 'string' || !TEST_PATH_RE.test(t) || t.includes('..')) {
      throw new Error(`sandbox_refused: invalid acceptance test path: ${String(t).slice(0, 120)}`);
    }
  }
}

/**
 * Verify a test path resolves inside the work dir (after join) — blocks
 * any traversal that slipped past the pattern.
 * @param {string} baseDir
 * @param {string} testPath
 * @returns {string} absolute path (inside baseDir)
 */
function resolveInside(baseDir, testPath) {
  const abs = resolve(baseDir, testPath);
  const rel = relative(baseDir, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`sandbox_refused: test path escapes work dir: ${testPath}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Docker helpers
// ---------------------------------------------------------------------------

/**
 * Locate the Docker CLI: PATH first, then the standard install locations
 * (Docker Desktop for macOS does not put its CLI on the default PATH).
 * @returns {string|null}
 */
function resolveDockerBin() {
  if (dockerBin) return dockerBin;
  const candidates = [
    process.env.KORIN_DOCKER_BIN,
    'docker',
    '/Applications/Docker.app/Contents/Resources/bin/docker',
    '/usr/local/bin/docker',
    '/opt/homebrew/bin/docker',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate !== 'docker' && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['version', '--format', '{{.Server.Version}}'], {
        stdio: 'pipe',
        timeout: 10000,
      });
      dockerBin = candidate;
      return dockerBin;
    } catch {
      // not this one — try the next candidate
    }
  }
  return null;
}
let dockerBin = null;

/** Run a Docker CLI command with an argument array (never a shell string). */
function docker(args, options = {}) {
  const bin = resolveDockerBin();
  if (!bin) {
    throw new Error('docker CLI not found on PATH or in standard install locations');
  }
  return execFileSync(bin, args, {
    stdio: 'pipe',
    encoding: 'utf8',
    ...options,
  });
}

/**
 * Check that Docker is present and the daemon answers.
 * @returns {{ ok: boolean, reason?: string }}
 */
export function sandboxAvailable() {
  if (!resolveDockerBin()) {
    return { ok: false, reason: 'docker CLI not found on PATH or in standard install locations' };
  }
  try {
    docker(['version', '--format', '{{.Server.Version}}'], { timeout: 10000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `docker unavailable: ${err.message}` };
  }
}

/** Best-effort removal of any running KORIN sandbox containers (timeout cleanup). */
async function cleanupSandboxContainers() {
  try {
    const ids = docker(['ps', '-q', '--filter', `label=${SANDBOX_LABEL}`, '--filter', 'status=running']);
    for (const id of ids.split('\n').filter(Boolean)) {
      try { docker(['kill', id], { timeout: 10000 }); } catch { /* already gone */ }
    }
  } catch { /* nothing to clean */ }
}

// ---------------------------------------------------------------------------
// Sandbox test execution
// ---------------------------------------------------------------------------

/**
 * Run pinned acceptance tests inside a locked-down container.
 *
 * @param {string} workDir — host directory with the checked-out repo (mounted read-only)
 * @param {string[]} testPaths — repo-relative test file paths
 * @param {Object} [options]
 * @param {string} [options.image] — container image (default SANDBOX_IMAGE)
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ output: string, exitCode: number, timedOut: boolean }>}
 */
export async function runTestsInSandbox(workDir, testPaths, options = {}) {
  const image = options.image || SANDBOX_IMAGE;
  const timeoutMs = options.timeoutMs || SANDBOX_LIMITS.timeoutMs;

  const availability = sandboxAvailable();
  if (!availability.ok) {
    // FAIL-CLOSED: never fall back to running untrusted code on the host.
    throw new Error(`sandbox_unavailable: ${availability.reason}`);
  }

  for (const t of testPaths) resolveInside(workDir, t);

  // Repo is mounted read-only at /repo; the container cwd is a writable
  // tmpfs at /work so tests that write artifacts still work — but only
  // inside the throwaway tmpfs, never on the host.
  const containerTestPaths = testPaths.map((t) => `/repo/${t}`);
  const args = [
    'run',
    '--rm',
    `--label=${SANDBOX_LABEL}`,
    '--network=none',
    '--read-only',
    `--memory=${SANDBOX_LIMITS.memory}`,
    `--cpus=${SANDBOX_LIMITS.cpus}`,
    '--pids-limit=' + SANDBOX_LIMITS.pidsLimit,
    '--tmpfs', '/tmp:rw,size=256m',
    '--tmpfs', '/work:rw,size=256m',
    '--security-opt', 'no-new-privileges',
    '-v', `${resolve(workDir)}:/repo:ro`,
    '-w', '/work',
    '--entrypoint', 'node',
    image,
    '--test',
    '--test-reporter=tap',
    ...containerTestPaths,
  ];

  try {
    const output = docker(args, { timeout: timeoutMs });
    return { output, exitCode: 0, timedOut: false };
  } catch (err) {
    if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
      await cleanupSandboxContainers();
      return { output: err.stdout?.toString() || '', exitCode: 124, timedOut: true };
    }
    // docker run exits non-zero when tests fail — that is a normal result,
    // not an infrastructure error. TAP output carries the verdict.
    const output = `${err.stdout?.toString() || ''}${err.stderr?.toString() || ''}`;
    if (output.includes('TAP version') || output.includes('not ok')) {
      return { output, exitCode: typeof err.status === 'number' ? err.status : 1, timedOut: false };
    }
    // Daemon/image-level failure: fail closed, never retry on the host.
    throw new Error(`sandbox_failed: ${output.trim().slice(0, 500) || err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Result of running acceptance tests.
 * @typedef {Object} CIRunResult
 * @property {boolean} passed — all tests passed
 * @property {number} testsRun — total number of tests executed
 * @property {number} testsPassed — number of tests that passed
 * @property {number} testsFailed — number of tests that failed
 * @property {Object[]} results — per-test results
 * @property {string} log — combined test output log
 * @property {boolean} sandboxed — true if tests ran in the container sandbox
 */

/**
 * Run a git command with bounded retries.
 *
 * Shallow/blobless fetches over flaky networks fail with "early EOF" /
 * ETIMEDOUT well before the timeout — retrying a couple of times turns a
 * false refusal into a real verdict. Still argument-array, no shell.
 *
 * @param {string[]} args
 * @param {Object} [opts]
 * @param {number} [opts.timeout]
 * @param {{ log: string }} [opts.log] — result object to append attempts to
 * @param {number} [opts.attempts]
 */
function gitWithRetry(args, opts = {}) {
  const attempts = opts.attempts || 3;
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return execFileSync('git', args, { stdio: 'pipe', timeout: opts.timeout || 120000 });
    } catch (err) {
      lastErr = err;
      const transient =
        err.code === 'ETIMEDOUT' ||
        /early EOF|disconnect|RPC failed|index-pack|fatal: the remote end/i.test(String(err.stderr || ''));
      if (!transient || i === attempts) break;
      if (opts.log) {
        opts.log.log += `[${new Date().toISOString()}] git ${args[0]} attempt ${i} failed (${err.code || 'error'}) — retrying\n`;
      }
    }
  }
  throw lastErr;
}

/**
 * Run acceptance tests against a specific commit.
 *
 * Host side: git clone/fetch/checkout only (validated args, execFileSync).
 * Test execution: Docker sandbox with network disabled — see runTestsInSandbox.
 *
 * @param {string} repoUrl — GitHub repository URL (https://github.com/owner/name.git)
 * @param {string} commitSha — the exact 40-char commit SHA to test
 * @param {string[]} acceptanceTests — list of test file paths pinned by the employer
 * @param {Object} [options]
 * @param {string} [options.baseDir] — base directory for worktrees (default: system temp)
 * @param {string} [options.image] — sandbox container image
 * @returns {Promise<CIRunResult>}
 */
export async function runAcceptanceTests(repoUrl, commitSha, acceptanceTests = [], options = {}) {
  // Validate ALL inputs before anything touches a subprocess.
  validateRunnerInputs(repoUrl, commitSha, acceptanceTests);

  const baseDir = options.baseDir || tmpdir();
  const worktreeDir = await mkdtemp(join(baseDir, 'korin-ci-'));

  const result = {
    passed: false,
    testsRun: 0,
    testsPassed: 0,
    testsFailed: 0,
    results: [],
    log: '',
    worktreePath: worktreeDir,
    sandboxed: true,
  };

  try {
    // Clone the repository — argument array, no shell.
    //
    // PERFORMANCE/RELIABILITY: the repo tree carries a tracked ~23 MB video,
    // and a full clone repeatedly died with "early EOF" mid-transfer. A
    // blobless (`--filter=blob:none`) clone transfers commits + trees only,
    // and sparse checkout then limits blob downloads to the code and tests
    // the suite actually reads (~1 MB instead of 23 MB). Root files such as
    // package.json are kept — `type: module` is required for ESM imports.
    result.log += `[${new Date().toISOString()}] Cloning ${repoUrl} (blobless, sparse)...\n`;
    gitWithRetry(['clone', '--filter=blob:none', '--sparse', repoUrl, worktreeDir], {
      timeout: 180000,
      log: result,
    });

    // Restrict the working tree to source + tests (root files stay included).
    execFileSync('git', ['-C', worktreeDir, 'sparse-checkout', 'set', 'src', 'tests'], {
      stdio: 'pipe',
      timeout: 30000,
    });

    // Fetch and checkout the exact commit
    result.log += `[${new Date().toISOString()}] Checking out ${commitSha}...\n`;
    gitWithRetry(['-C', worktreeDir, 'fetch', '--filter=blob:none', 'origin', commitSha], {
      timeout: 180000,
      log: result,
    });
    execFileSync('git', ['-C', worktreeDir, 'checkout', commitSha], {
      stdio: 'pipe',
      timeout: 120000,
    });

    // Verify working tree is clean at the exact commit (no uncommitted changes)
    const status = execFileSync('git', ['-C', worktreeDir, 'status', '--porcelain'], {
      stdio: 'pipe',
      encoding: 'utf8',
    });
    if (status.trim().length > 0) {
      result.log += `[${new Date().toISOString()}] WARNING: working tree has uncommitted changes\n`;
    }

    // SECURITY: Do NOT run `npm install` from untrusted code.
    // If tests need dependencies, they must already be available or the
    // test file must be self-contained (Node stdlib only).
    result.log += `[${new Date().toISOString()}] Skipping npm install (untrusted code — security policy)\n`;

    if (acceptanceTests.length === 0) {
      result.log += `[${new Date().toISOString()}] No acceptance tests pinned — cannot evaluate\n`;
      return result;
    }

    // Filter to only test files that exist at this commit
    const testFiles = [];
    for (const t of acceptanceTests) {
      try {
        await access(resolveInside(worktreeDir, t));
        testFiles.push(t);
      } catch {
        // file doesn't exist at this commit
      }
    }

    if (testFiles.length === 0) {
      result.log += `[${new Date().toISOString()}] None of the pinned acceptance test files exist at this commit\n`;
      acceptanceTests.forEach((t) => {
        result.results.push({
          testName: t,
          passed: false,
          error: 'test file not found at submitted commit',
          durationMs: 0,
        });
      });
      result.testsRun = acceptanceTests.length;
      result.testsFailed = acceptanceTests.length;
      return result;
    }

    result.log += `[${new Date().toISOString()}] Running in sandbox (${options.image || SANDBOX_IMAGE}, network=none): node --test ${testFiles.join(' ')}\n`;

    const sandbox = await runTestsInSandbox(worktreeDir, testFiles, { image: options.image });
    if (sandbox.timedOut) {
      result.log += `[${new Date().toISOString()}] ERROR: sandbox timed out after ${SANDBOX_LIMITS.timeoutMs}ms\n`;
      result.passed = false;
      result.testsRun = testFiles.length;
      result.testsFailed = testFiles.length;
      result.results = testFiles.map((t) => ({
        testName: t,
        passed: false,
        error: 'sandbox timeout',
        durationMs: 0,
      }));
      return result;
    }

    result.log += sandbox.output + '\n';

    // Parse TAP output from node --test
    const parseResults = parseTapOutput(sandbox.output);

    result.testsRun = parseResults.testsRun;
    result.testsPassed = parseResults.testsPassed;
    result.testsFailed = parseResults.testsFailed;
    result.results = parseResults.results;
    result.passed = result.testsFailed === 0 && result.testsRun > 0;

  } catch (err) {
    // Includes sandbox_unavailable / sandbox_failed / input validation —
    // everything fails closed with passed=false and the reason in the log.
    result.log += `[${new Date().toISOString()}] ERROR: ${err.message}\n`;
    result.passed = false;
    if (result.testsRun === 0 && err.message.startsWith('sandbox_')) {
      result.sandboxed = false;
      result.results = acceptanceTests.map((t) => ({
        testName: t,
        passed: false,
        error: err.message,
        durationMs: 0,
      }));
      result.testsRun = acceptanceTests.length;
      result.testsFailed = acceptanceTests.length;
    }
  } finally {
    // Clean up worktree
    try {
      await rm(worktreeDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  return result;
}

/**
 * Parse TAP output from `node --test` into structured results.
 *
 * @param {string} output — raw test output
 * @returns {Object} { testsRun, testsPassed, testsFailed, results[] }
 */
function parseTapOutput(output) {
  const results = [];
  let testsRun = 0;
  let testsPassed = 0;
  let testsFailed = 0;

  // node --test produces TAP-like output with lines like:
  //   ok 1 - test name
  //   not ok 2 - test name
  const lines = output.split('\n');
  for (const line of lines) {
    const okMatch = line.match(/^ok\s+\d+\s+-\s+(.+)/);
    const notOkMatch = line.match(/^not ok\s+\d+\s+-\s+(.+)/);

    if (okMatch) {
      testsRun++;
      testsPassed++;
      results.push({
        testName: okMatch[1].trim(),
        passed: true,
        error: null,
        durationMs: 0,
      });
    } else if (notOkMatch) {
      testsRun++;
      testsFailed++;
      results.push({
        testName: notOkMatch[1].trim(),
        passed: false,
        error: 'test failed',
        durationMs: 0,
      });
    }
  }

  return { testsRun, testsPassed, testsFailed, results };
}

/**
 * Check if a git repository has uncommitted changes (dirty working tree).
 * Used to detect if a submitted commit has been modified after the fact.
 *
 * @param {string} repoPath — path to the git repository
 * @returns {boolean} true if the working tree is dirty
 */
export function isWorkingTreeDirty(repoPath) {
  try {
    const status = execFileSync('git', ['-C', repoPath, 'status', '--porcelain'], {
      stdio: 'pipe',
      encoding: 'utf8',
    });
    return status.trim().length > 0;
  } catch (err) {
    return false;
  }
}
