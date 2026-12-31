import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, appendSummary, formatMs, formatSec, runQuick } from './bench-utils.mjs';

const ITERATIONS = 30;
const MAIN_NX_TASKS = 482;

const ESLINT_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'eslint');

const CASES = [
  { id: 'yarn-node', label: 'yarn run -T node -v', cmd: 'yarn', args: ['run', '-T', 'node', '-v'] },
  { id: 'node', label: 'node -v', cmd: 'node', args: ['-v'] },
  { id: 'bun', label: 'bun -v', cmd: 'bun', args: ['-v'] },
  {
    id: 'yarn-eslint',
    label: 'yarn run -T eslint --version',
    cmd: 'yarn',
    args: ['run', '-T', 'eslint', '--version'],
  },
  {
    id: 'node-eslint',
    label: 'node ./node_modules/.bin/eslint --version',
    cmd: 'node',
    args: [ESLINT_BIN, '--version'],
  },
  {
    id: 'bun-eslint',
    label: 'bun ./node_modules/.bin/eslint --version',
    cmd: 'bun',
    args: [ESLINT_BIN, '--version'],
  },
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((acc, v) => acc + v, 0);
  const meanMs = totalMs / samples.length;
  return {
    totalMs,
    meanMs,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
  };
}

function main() {
  const statsById = new Map();

  console.log(`=== CLI Wrapper Overhead Benchmark (${ITERATIONS} sequential invocations after 1 warmup) ===`);
  console.log(`Host: ${os.cpus().length} CPUs, ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`);

  for (const c of CASES) {
    const warmup = runQuick(c.cmd, c.args);
    if (warmup.status !== 0) {
      console.error(`ERROR: warmup failed for "${c.label}" (exit=${warmup.status}): ${warmup.stderr || warmup.stdout}`);
      process.exit(1);
    }

    const samples = [];
    for (let i = 0; i < ITERATIONS; i++) {
      const res = runQuick(c.cmd, c.args);
      if (res.status !== 0) {
        console.error(`ERROR: run ${i + 1} failed for "${c.label}" (exit=${res.status}): ${res.stderr || res.stdout}`);
        process.exit(1);
      }
      samples.push(res.wallMs);
    }

    const summary = summarize(samples);
    statsById.set(c.id, { ...c, warmupMs: warmup.wallMs, ...summary, versionOut: warmup.stdout.trim() });
    console.log(
      `  ${c.label.padEnd(44)} total=${formatSec(summary.totalMs)}  mean=${formatMs(summary.meanMs)}  p50=${formatMs(summary.p50Ms)}  p95=${formatMs(summary.p95Ms)}  warmup=${formatMs(warmup.wallMs)}`,
    );
  }

  const yarnNode = statsById.get('yarn-node');
  const directNode = statsById.get('node');
  const yarnEslint = statsById.get('yarn-eslint');
  const directEslint = statsById.get('node-eslint');
  const bunEslint = statsById.get('bun-eslint');

  const nodeTaxMean = yarnNode.meanMs - directNode.meanMs;
  const nodeTaxP50 = yarnNode.p50Ms - directNode.p50Ms;
  const eslintTaxMean = yarnEslint.meanMs - directEslint.meanMs;
  const eslintTaxP50 = yarnEslint.p50Ms - directEslint.p50Ms;
  const bunVsNodeEslintMean = directEslint.meanMs - bunEslint.meanMs;

  const lines = [];
  lines.push('## Job 3: CLI Wrapper Benchmark (`yarn run -T` vs direct `node` vs `bun`)');
  lines.push('');
  lines.push(`- **Runner:** ${os.cpus().length} vCPUs, ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`);
  lines.push(`- **Methodology:** 1 warm-up call + ${ITERATIONS} sequential timed invocations per command.`);
  lines.push('');

  lines.push(`### Sequential Timing (${ITERATIONS}x)`);
  lines.push('');
  lines.push('| Command | Total (30x) | Mean | p50 | p95 | Min / Max | Warm-up |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const c of CASES) {
    const s = statsById.get(c.id);
    lines.push(
      `| \`${s.label}\` | ${formatSec(s.totalMs)} | ${formatMs(s.meanMs)} | ${formatMs(s.p50Ms)} | ${formatMs(s.p95Ms)} | ${formatMs(s.minMs)} / ${formatMs(s.maxMs)} | ${formatMs(s.warmupMs)} |`,
    );
  }
  lines.push('');

  lines.push(`### Per-Invocation Wrapper Tax & Extrapolation to \`main\`'s ${MAIN_NX_TASKS} Nx Tasks`);
  lines.push('');
  lines.push('| Comparison | Mean Tax / Call | p50 Tax / Call | Serial CPU-s (482 tasks) | Wall @ `NX_PARALLEL=5` | Wall @ `NX_PARALLEL=4` |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');

  const rows = [
    ['`yarn run -T node -v` − `node -v`', nodeTaxMean, nodeTaxP50],
    ['`yarn run -T eslint --version` − `node ./node_modules/.bin/eslint --version`', eslintTaxMean, eslintTaxP50],
    ['`node ./node_modules/.bin/eslint --version` − `bun ./node_modules/.bin/eslint --version`', bunVsNodeEslintMean, directEslint.p50Ms - bunEslint.p50Ms],
  ];

  for (const [label, meanDiff, p50Diff] of rows) {
    const serialSec = (meanDiff * MAIN_NX_TASKS) / 1000;
    const par5Sec = serialSec / 5;
    const par4Sec = serialSec / 4;
    lines.push(
      `| ${label} | ${formatMs(meanDiff)} | ${formatMs(p50Diff)} | ${serialSec.toFixed(1)}s | ${par5Sec.toFixed(1)}s | ${par4Sec.toFixed(1)}s |`,
    );
  }
  lines.push('');

  appendSummary(lines.join('\n'));
}

main();
