import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../..');
export const RESULTS_DIR = path.join(REPO_ROOT, '.fork-bench-results');

export const PACKAGES = [
  {
    name: 'react-button',
    dir: 'packages/react-components/react-button/library',
    setupFile: 'packages/react-components/react-button/library/config/tests.cjs',
    usesGriffelSerializer: true,
    profile: '@griffel/jest-serializer + overridesWin + isConformant + a11y-testing',
  },
  {
    name: 'react-table',
    dir: 'packages/react-components/react-table/library',
    setupFile: 'packages/react-components/react-table/library/config/tests.cjs',
    usesGriffelSerializer: true,
    profile: '17 isConformant files (ts.createProgram) + 16 .snap + 30 inline snapshots',
  },
  {
    name: 'react-headless-components-preview',
    dir: 'packages/react-components/react-headless-components-preview/library',
    setupFile: 'packages/react-components/react-headless-components-preview/library/config/tests.cjs',
    usesGriffelSerializer: false,
    profile: 'disableTypeTests: true, ~100 serial jest-axe runs + tests.cjs jsdom shims',
  },
];

export function ensureResultsDir() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  return RESULTS_DIR;
}

/**
 * Parse GNU `/usr/bin/time -v` output.
 */
export function parseGnuTimeVerbose(text) {
  const result = {
    elapsedSec: null,
    userSec: null,
    sysSec: null,
    peakRssKb: null,
    peakRssMb: null,
    raw: text,
  };

  if (!text) {
    return result;
  }

  const elapsedMatch = text.match(/Elapsed \(wall clock\) time.*?:\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/);
  if (elapsedMatch) {
    const hours = elapsedMatch[1] ? Number(elapsedMatch[1]) : 0;
    const minutes = Number(elapsedMatch[2]);
    const seconds = Number(elapsedMatch[3]);
    result.elapsedSec = hours * 3600 + minutes * 60 + seconds;
  }

  const userMatch = text.match(/User time \(seconds\):\s*([\d.]+)/);
  if (userMatch) {
    result.userSec = Number(userMatch[1]);
  }

  const sysMatch = text.match(/System time \(seconds\):\s*([\d.]+)/);
  if (sysMatch) {
    result.sysSec = Number(sysMatch[1]);
  }

  const rssMatch = text.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  if (rssMatch) {
    result.peakRssKb = Number(rssMatch[1]);
    result.peakRssMb = result.peakRssKb / 1024;
  }

  return result;
}

/**
 * Run a command wrapped in `/usr/bin/time -v -o <timeFile>` (falling back to plain spawn if `/usr/bin/time` is absent).
 */
export function runTimedCommand({ label, command, args, cwd, env = {} }) {
  ensureResultsDir();
  const safeLabel = label.replace(/[^a-zA-Z0-9._-]/g, '_');
  const timeFile = path.join(RESULTS_DIR, `${safeLabel}.time`);
  const logFile = path.join(RESULTS_DIR, `${safeLabel}.log`);

  if (fs.existsSync(timeFile)) {
    fs.unlinkSync(timeFile);
  }

  const hasGnuTime = fs.existsSync('/usr/bin/time');
  const spawnBin = hasGnuTime ? '/usr/bin/time' : command;
  const spawnArgs = hasGnuTime ? ['-v', '-o', timeFile, command, ...args] : args;

  const t0 = performance.now();
  const proc = spawnSync(spawnBin, spawnArgs, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  const jsElapsedSec = (performance.now() - t0) / 1000;

  const stdout = proc.stdout ?? '';
  const stderr = proc.stderr ?? '';
  const combinedOutput = [stdout, stderr].filter(Boolean).join('\n');
  fs.writeFileSync(logFile, combinedOutput, 'utf8');

  const timeText = fs.existsSync(timeFile) ? fs.readFileSync(timeFile, 'utf8') : '';
  const timeStats = parseGnuTimeVerbose(timeText);

  return {
    label,
    exitCode: proc.status ?? (proc.error ? 1 : 0),
    signal: proc.signal ?? null,
    spawnError: proc.error ? String(proc.error) : null,
    wallSec: timeStats.elapsedSec ?? jsElapsedSec,
    jsElapsedSec,
    userSec: timeStats.userSec,
    sysSec: timeStats.sysSec,
    peakRssMb: timeStats.peakRssMb,
    stdout,
    stderr,
    combinedOutput,
    logFile,
    timeFile,
  };
}

export function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str ?? '').replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Parse Jest JSON output produced by `--json --outputFile=<path>`.
 */
export function parseJestJsonReport(jsonPath) {
  if (!fs.existsSync(jsonPath)) {
    return null;
  }
  const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const snap = data.snapshot ?? {};
  return {
    success: Boolean(data.success),
    suitesPassed: data.numPassedTestSuites ?? 0,
    suitesFailed: data.numFailedTestSuites ?? 0,
    suitesPending: data.numPendingTestSuites ?? 0,
    suitesTotal: data.numTotalTestSuites ?? 0,
    testsPassed: data.numPassedTests ?? 0,
    testsFailed: data.numFailedTests ?? 0,
    testsSkipped: (data.numPendingTests ?? 0) + (data.numTodoTests ?? 0),
    testsTotal: data.numTotalTests ?? 0,
    snapshotsPassed: snap.matched ?? 0,
    snapshotsFailed: snap.unmatched ?? 0,
    snapshotsTotal: snap.total ?? 0,
  };
}

/**
 * Parse Bun test output (Bun 1.5+).
 */
export function parseBunTestOutput(rawOutput) {
  const text = stripAnsi(rawOutput);
  const lines = text.split(/\r?\n/);

  const matchLastNumber = regex => {
    let val = null;
    for (const line of lines) {
      const m = line.match(regex);
      if (m) {
        val = Number(m[1]);
      }
    }
    return val;
  };

  const passed = matchLastNumber(/^\s*(\d+)\s+pass\b/) ?? 0;
  const failed = matchLastNumber(/^\s*(\d+)\s+fail\b/) ?? 0;
  const skipped = (matchLastNumber(/^\s*(\d+)\s+skip\b/) ?? 0) + (matchLastNumber(/^\s*(\d+)\s+todo\b/) ?? 0);
  const errors = matchLastNumber(/^\s*(\d+)\s+error\b/) ?? 0;

  let ranTests = null;
  let ranFiles = null;
  let bunReportedSec = null;
  for (const line of lines) {
    const m = line.match(/Ran\s+(\d+)\s+tests?\s+across\s+(\d+)\s+files?\.\s+\[([\d.]+)(ms|s)\]/);
    if (m) {
      ranTests = Number(m[1]);
      ranFiles = Number(m[2]);
      bunReportedSec = m[4] === 'ms' ? Number(m[3]) / 1000 : Number(m[3]);
    }
  }

  let snapshotsPassed = null;
  let snapshotsFailed = null;
  for (const line of lines) {
    const snapLine = line.match(/(\d+)\s+snapshots?\s+passed(?:,\s*(\d+)\s+failed)?/i);
    if (snapLine) {
      snapshotsPassed = Number(snapLine[1]);
      snapshotsFailed = snapLine[2] ? Number(snapLine[2]) : 0;
    }
  }

  const failureLines = extractBunFailureLines(lines, 30);

  return {
    passed,
    failed,
    skipped,
    errors,
    ranTests: ranTests ?? passed + failed + skipped,
    ranFiles,
    bunReportedSec,
    snapshotsPassed,
    snapshotsFailed,
    failureLines,
  };
}

function extractBunFailureLines(lines, maxLines = 30) {
  const out = [];
  let capturing = false;
  let blockBudget = 0;

  for (const line of lines) {
    if (out.length >= maxLines) {
      break;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (capturing && blockBudget > 0) {
        blockBudget--;
        if (blockBudget === 0) {
          capturing = false;
        }
      }
      continue;
    }

    const isFailHeader =
      /^\(fail\)/.test(trimmed) ||
      /^error:/i.test(trimmed) ||
      /^SyntaxError:|^TypeError:|^ReferenceError:|^Error:/.test(trimmed) ||
      /^\d+\s+tests?\s+failed/i.test(trimmed) ||
      /Cannot find module|Cannot find package|Snapshot.*mismatch|Failed to resolve/i.test(trimmed);

    if (isFailHeader) {
      capturing = true;
      blockBudget = 4;
      out.push(line);
    } else if (capturing) {
      out.push(line);
      blockBudget--;
      if (blockBudget <= 0) {
        capturing = false;
      }
    }
  }

  if (out.length === 0) {
    return lines.filter(l => l.trim().length > 0).slice(-Math.min(maxLines, 20));
  }
  return out.slice(0, maxLines);
}

export function formatSec(val) {
  return val == null || Number.isNaN(val) ? 'n/a' : `${val.toFixed(2)}s`;
}

export function formatMb(val) {
  return val == null || Number.isNaN(val) ? 'n/a' : `${val.toFixed(1)} MB`;
}

/**
 * Unescape Jest 28 `escapeString: true` quote escapes so we can check if a snapshot diff
 * is purely an `escapeString` formatting delta vs. a real content/DOM difference.
 */
function normalizeEscapedQuotes(str) {
  return String(str ?? '')
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"');
}

function classifyFailureRecord(record) {
  const joined = record.lines.join('\n');
  const title = record.title ?? '';

  if (/Path\s+.*?\s+does not exist/i.test(joined) && /isConformant/i.test(joined)) {
    return 'isConformant-componentPath';
  }

  const isSnapshot = /toMatch(?:Inline)?Snapshot/i.test(joined);
  if (isSnapshot) {
    // Check Expected/Received pair (common for toMatchInlineSnapshot)
    const expMatch = joined.match(/^\s*Expected:\s*(.+)$/m);
    const recMatch = joined.match(/^\s*Received:\s*(.+)$/m);
    if (expMatch && recMatch) {
      if (normalizeEscapedQuotes(expMatch[1]) === normalizeEscapedQuotes(recMatch[1])) {
        return 'snapshot-escapeString';
      }
      if (/___[a-z0-9]{7}/i.test(recMatch[1])) {
        return 'snapshot-griffel';
      }
      return 'snapshot-other';
    }

    // Check unified diff lines (`- ...` vs `+ ...`) for external .snap snapshots
    const minusLines = [];
    const plusLines = [];
    for (const line of record.lines) {
      if (/^-\s/.test(line) && !/^---/.test(line)) {
        minusLines.push(line.slice(1).trim());
      } else if (/^\+\s/.test(line) && !/^\+\+\+/.test(line)) {
        plusLines.push(line.slice(1).trim());
      }
    }
    if (minusLines.length > 0 && minusLines.length === plusLines.length) {
      const onlyEscapeString = minusLines.every(
        (mLine, idx) => normalizeEscapedQuotes(mLine) === normalizeEscapedQuotes(plusLines[idx]),
      );
      if (onlyEscapeString) {
        return 'snapshot-escapeString';
      }
    }
    if (plusLines.some(l => /___[a-z0-9]{7}/i.test(l))) {
      return 'snapshot-griffel';
    }
    return 'snapshot-other';
  }

  if (
    /overridesWin|make-styles-overrides-win|"className" passed last wins|mergeClasses/i.test(`${title}\n${joined}`)
  ) {
    return 'overridesWin';
  }

  if (/isConformant|react-conformance/i.test(`${title}\n${joined}`)) {
    return 'isConformant-other';
  }

  return 'functional-other';
}

/**
 * Parse Bun test output into categorized failure records, separating `escapeString` snapshot
 * diffs from Griffel snapshot diffs, `overridesWin`, `isConformant`, and functional failures.
 */
export function categorizeBunFailures(rawOutput) {
  const text = stripAnsi(rawOutput);
  const lines = text.split(/\r?\n/);

  const records = [];
  let currentFile = null;
  let currentBlock = [];

  const flushDescribeError = () => {
    if (currentBlock.length === 0) {
      return;
    }
    const header = currentBlock[0] ?? '(unhandled error)';
    const rec = {
      kind: 'describe-or-file',
      file: currentFile,
      title: header.slice(0, 140),
      lines: currentBlock,
    };
    rec.category = classifyFailureRecord(rec);
    records.push(rec);
    currentBlock = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    const groupFileMatch = trimmed.match(/^(?:##\[group\])?((?:\.\/)?src\/[^\s:]+\.(?:test|spec)\.[jt]sx?):$/);
    if (groupFileMatch) {
      flushDescribeError();
      currentFile = groupFileMatch[1];
      continue;
    }

    if (trimmed === '##[endgroup]' || trimmed === '##[error]') {
      continue;
    }

    if (/^-{5,}$/.test(trimmed)) {
      flushDescribeError();
      continue;
    }

    const failMatch = trimmed.match(/^\(fail\)\s+(.+?)(?:\s+\[[\d.]+(?:ms|s)\])?$/);
    if (failMatch) {
      const rec = {
        kind: 'test',
        file: currentFile,
        title: failMatch[1],
        lines: currentBlock.length > 0 ? currentBlock : [trimmed],
      };
      rec.category = classifyFailureRecord(rec);
      records.push(rec);
      currentBlock = [];
      continue;
    }

    if (/^\((?:pass|skip|todo)\)\s+/.test(trimmed) || /^Ran\s+\d+\s+tests?\s+across\s+\d+\s+files?/i.test(trimmed)) {
      flushDescribeError();
      continue;
    }

    const isErrorStart =
      /^error:/i.test(trimmed) ||
      /^(?:SyntaxError|TypeError|ReferenceError|RangeError|AssertionError|Error):/.test(trimmed);

    if (isErrorStart) {
      flushDescribeError();
      currentBlock = [rawLine];
    } else if (currentBlock.length > 0 && currentBlock.length < 40) {
      currentBlock.push(rawLine);
    }
  }
  flushDescribeError();

  const counts = {};
  for (const rec of records) {
    counts[rec.category] = (counts[rec.category] ?? 0) + 1;
  }

  // Extract `[bun-preload] componentPath resolved via <source>` diagnostic lines if present.
  const componentPathSources = new Set();
  for (const line of lines) {
    const m = line.match(/\[bun-preload\]\s+componentPath resolved via\s+([^:]+):/);
    if (m) {
      componentPathSources.add(m[1].trim());
    }
  }

  return {
    records,
    counts,
    componentPathSources: [...componentPathSources],
  };
}

export function appendStepSummary(markdown) {
  console.log(markdown);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
  }
}
