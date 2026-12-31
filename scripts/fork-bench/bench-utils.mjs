import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const REPO_ROOT = process.cwd();

export const PACKAGES = [
  { name: 'react-utilities', dir: 'packages/react-components/react-utilities' },
  { name: 'react-button', dir: 'packages/react-components/react-button/library' },
  { name: 'react-menu', dir: 'packages/react-components/react-menu/library' },
  { name: 'react-table', dir: 'packages/react-components/react-table/library' },
  { name: 'react-components', dir: 'packages/react-components/react-components' },
];

const HAS_GNU_TIME = existsSync('/usr/bin/time');

export function stripAnsi(text) {
  return String(text ?? '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

function parseGnuTime(text) {
  const maxRssMatch = text.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  const userMatch = text.match(/User time \(seconds\):\s*([\d.]+)/);
  const sysMatch = text.match(/System time \(seconds\):\s*([\d.]+)/);
  const cpuMatch = text.match(/Percent of CPU this job got:\s*(\d+)%/);
  return {
    peakRssKb: maxRssMatch ? Number(maxRssMatch[1]) : null,
    peakRssMb: maxRssMatch ? Number(maxRssMatch[1]) / 1024 : null,
    userSec: userMatch ? Number(userMatch[1]) : null,
    sysSec: sysMatch ? Number(sysMatch[1]) : null,
    cpuPct: cpuMatch ? Number(cpuMatch[1]) : null,
  };
}

/**
 * Execute a command wrapped in `/usr/bin/time -v -o <file>` when available so
 * peak RSS and CPU stats are captured without polluting command stderr.
 */
export function runTimed(cmd, args = [], options = {}) {
  const { cwd = REPO_ROOT, env = process.env, timeoutMs = 180_000 } = options;

  let tmpDir = null;
  let timeFile = null;
  let execCmd = cmd;
  let execArgs = args;

  if (HAS_GNU_TIME) {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fork-bench-time-'));
    timeFile = path.join(tmpDir, 'time.txt');
    execCmd = '/usr/bin/time';
    execArgs = ['-v', '-o', timeFile, '--', cmd, ...args];
  }

  const start = performance.now();
  const res = spawnSync(execCmd, execArgs, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const wallMs = performance.now() - start;

  let timeStats = { peakRssKb: null, peakRssMb: null, userSec: null, sysSec: null, cpuPct: null };
  if (timeFile && existsSync(timeFile)) {
    try {
      timeStats = parseGnuTime(readFileSync(timeFile, 'utf8'));
    } catch {
      // keep defaults
    }
  }
  if (tmpDir) {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  return {
    cmd,
    args,
    commandDisplay: [cmd, ...args].join(' '),
    status: res.status ?? (res.error ? -1 : 1),
    signal: res.signal ?? null,
    error: res.error ? res.error.message : null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    wallMs,
    ...timeStats,
  };
}

export function runQuick(cmd, args = [], options = {}) {
  const { cwd = REPO_ROOT, env = process.env, timeoutMs = 30_000 } = options;
  const start = performance.now();
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const wallMs = performance.now() - start;
  return {
    status: res.status ?? (res.error ? -1 : 1),
    signal: res.signal ?? null,
    error: res.error ? res.error.message : null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    wallMs,
  };
}

export function safeUnlink(filePath) {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}

export function appendSummary(markdown) {
  const text = markdown.endsWith('\n') ? markdown : `${markdown}\n`;
  process.stdout.write(text);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, text, 'utf8');
  }
}

export function formatSec(ms) {
  if (ms == null || Number.isNaN(ms)) return 'n/a';
  return `${(ms / 1000).toFixed(2)}s`;
}

export function formatMs(ms) {
  if (ms == null || Number.isNaN(ms)) return 'n/a';
  return `${ms.toFixed(1)} ms`;
}

export function formatRss(mb) {
  if (mb == null || Number.isNaN(mb)) return 'n/a';
  return `${Math.round(mb)} MiB`;
}

export function formatSpeedup(baselineMs, candidateMs) {
  if (!baselineMs || !candidateMs || candidateMs <= 0) return 'n/a';
  return `${(baselineMs / candidateMs).toFixed(2)}x`;
}

export function firstLines(text, maxLines = 10) {
  const cleaned = stripAnsi(text).trim();
  if (!cleaned) return '(empty)';
  const lines = cleaned.split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join('\n');
  return [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines)`].join('\n');
}
