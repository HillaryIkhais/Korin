/**
 * ci-runner.js — Real CI test execution using isolated git worktrees.
 *
 * The evaluator checks out the exact submitted commit in a temporary
 * worktree and runs the acceptance tests there. This guarantees:
 *   - The code being tested is exactly the commit the agent submitted
 *   - No contamination from the evaluator's working directory
 *   - Each evaluation is reproducible from the commit SHA
 *
 * Pure Node.js — no external dependencies beyond the standard library.
 */

import { execSync } from 'child_process';
import { mkdtemp, rm, readFile, readdir } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

/**
 * Result of running acceptance tests.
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
 * @param {string} repoUrl — GitHub repository URL (e.g. https://github.com/owner/repo)
 * @param {string} commitSha — the exact commit SHA to test
 * @param {string[]} acceptanceTests — list of test file patterns to run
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
    // Clone the repository into the worktree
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

    // Install dependencies if package.json exists
    const pkgPath = join(worktreeDir, 'package.json');
    try {
      await readFile(pkgPath, 'utf8');
      result.log += `[${new Date().toISOString()}] Installing dependencies...\n`;
      execSync(`npm install`, {
        cwd: worktreeDir,
        stdio: 'pipe',
        timeout: 120000,
      });
    } catch (err) {
      result.log += `[${new Date().toISOString()}] No package.json found, skipping install.\n`;
    }

    // Determine test command
    let testCmd;
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
      testCmd = pkg.scripts?.test || 'node --test tests/*.test.js';
    } catch (err) {
      testCmd = 'node --test tests/*.test.js';
    }

    // Run the acceptance tests
    result.log += `[${new Date().toISOString()}] Running: ${testCmd}\n`;

    let testOutput = '';
    let testPassed = true;

    try {
      testOutput = execSync(testCmd, {
        cwd: worktreeDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 120000,
        encoding: 'utf8',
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
    } catch (err) {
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
