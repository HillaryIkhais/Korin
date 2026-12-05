/**
 * ci-runner.js — Real CI test execution using isolated git worktrees.
 *
 * The evaluator checks out the exact submitted commit in a temporary
 * worktree and runs the employer-pinned acceptance tests there.
 *
 * SECURITY: Does NOT run `npm install` from the submitted repository.
 * Untrusted install scripts can exfiltrate environment variables including
 * signing keys. Tests are run with `node --test` against the specific
 * acceptance test files pinned by the employer at funding time — not the
 * repository's own test command (which could be anything).
 *
 * Pure Node.js — no external dependencies beyond the standard library.
 */

import { execSync } from 'child_process';
import { mkdtemp, rm, access } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Result of running one acceptance test.
 * @typedef {Object} CITestResult
 * @property {string} testName — name of the test
 * @property {boolean} passed — whether the test passed
 * @property {string} error — error message if failed, null if passed
 * @property {number} durationMs — how long the test took
 */

/**
 * Full CI evaluation result.
 * @typedef {Object} CIRunResult
 * @property {boolean} passed — all tests passed
 * @property {number} testsRun — total number of tests executed
 * @property {number} testsPassed — number of tests that passed
 * @property {number} testsFailed — number of tests that failed
 * @property {CITestResult[]} results — per-test results
 * @property {string} log — combined test output log
 * @property {string} worktreePath — path to the worktree used (for debugging)
 */

/**
 * Run acceptance tests against a specific commit in an isolated worktree.
 *
 * @param {string} repoUrl — GitHub repository URL
 * @param {string} commitSha — the exact commit SHA to test
 * @param {string[]} acceptanceTests — list of test file paths pinned by the employer
 * @param {Object} [options]
 * @param {string} [options.baseDir] — base directory for worktrees (default: system temp)
 * @returns {Promise<CIRunResult>}
 */
export async function runAcceptanceTests(repoUrl, commitSha, acceptanceTests = [], options = {}) {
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
  };

  try {
    // Clone the repository (shallow, single branch)
    result.log += `[${new Date().toISOString()}] Cloning ${repoUrl}...\n`;
    execSync(`git clone --depth 1 "${repoUrl}" "${worktreeDir}"`, {
      stdio: 'pipe',
      timeout: 120000,
    });

    // Fetch and checkout the exact commit
    result.log += `[${new Date().toISOString()}] Checking out ${commitSha}...\n`;
    execSync(`git -C "${worktreeDir}" fetch origin "${commitSha}"`, {
      stdio: 'pipe',
      timeout: 120000,
    });
    execSync(`git -C "${worktreeDir}" checkout "${commitSha}"`, {
      stdio: 'pipe',
      timeout: 30000,
    });

    // Verify working tree is clean at the exact commit (no uncommitted changes)
    const status = execSync(`git -C "${worktreeDir}" status --porcelain`, {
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

    // Run the pinned acceptance test files directly with node --test
    // No npm test script — we control exactly which files run
    if (acceptanceTests.length === 0) {
      result.log += `[${new Date().toISOString()}] No acceptance tests pinned — cannot evaluate\n`;
      return result;
    }

    // Filter to only test files that exist at this commit
    const testFiles = [];
    for (const t of acceptanceTests) {
      const fullPath = join(worktreeDir, t);
      try {
        await access(fullPath);
        testFiles.push(fullPath);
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

    result.log += `[${new Date().toISOString()}] Running: node --test --experimental-test-reporter=tap ${testFiles.map((t) => `"${t}"`).join(' ')}\n`;

    let testOutput = '';
    let testPassed = true;

    try {
      testOutput = execSync(`node --test --experimental-test-reporter=tap ${testFiles.map((t) => `"${t}"`).join(' ')}`, {
        cwd: worktreeDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 120000,
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '--experimental-test-reporter=tap' },
      });
    } catch (err) {
      testPassed = false;
      testOutput = err.stdout ? err.stdout.toString() : '';
      testOutput += err.stderr ? err.stderr.toString() : '';
      if (!testOutput) testOutput = err.message;
    }

    result.log += testOutput + '\n';

    // Parse TAP output from node --test
    const parseResults = parseTapOutput(testOutput);

    result.testsRun = parseResults.testsRun;
    result.testsPassed = parseResults.testsPassed;
    result.testsFailed = parseResults.testsFailed;
    result.results = parseResults.results;
    result.passed = result.testsFailed === 0 && result.testsRun > 0;

  } catch (err) {
    result.log += `[${new Date().toISOString()}] ERROR: ${err.message}\n`;
    result.passed = false;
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
    const status = execSync(`git -C "${repoPath}" status --porcelain`, {
      stdio: 'pipe',
      encoding: 'utf8',
    });
    return status.trim().length > 0;
  } catch (err) {
    return false;
  }
}
