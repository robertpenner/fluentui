import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  RESULTS_DIR,
  appendStepSummary,
  ensureResultsDir,
  formatMb,
  formatSec,
  parseJestJsonReport,
  runTimedCommand,
} from './bench-utils.mjs';

const PKG_REL = 'packages/react-components/react-table/library';
const PKG_ABS = path.join(REPO_ROOT, PKG_REL);
const IS_CONFORMANT_PATH = path.join(PKG_ABS, 'src/testing/isConformant.ts');
const JEST_BIN = path.join(REPO_ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
const BATCHED_SCRIPT = path.join(REPO_ROOT, 'scripts/fork-bench/batched-ts-conformance.mjs');
const CACHE_DIR = path.join(PKG_ABS, 'node_modules', '.cache', 'jest');

if (!fs.existsSync(JEST_BIN)) {
  console.error(`Jest binary not found at ${JEST_BIN}. Run yarn install first.`);
  process.exit(1);
}

ensureResultsDir();

function runReactTableJest(label) {
  // Cold Jest cache before each pass for apples-to-apples paired timing.
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });

  const jsonOutPath = path.join(RESULTS_DIR, `${label}.json`);
  if (fs.existsSync(jsonOutPath)) {
    fs.unlinkSync(jsonOutPath);
  }

  const run = runTimedCommand({
    label,
    command: process.execPath,
    args: [JEST_BIN, '--config', 'jest.config.cjs', '--ci', '--maxWorkers=1', '--json', `--outputFile=${jsonOutPath}`],
    cwd: PKG_ABS,
    env: { CI: 'true' },
  });

  const parsed = parseJestJsonReport(jsonOutPath);
  const ok = run.exitCode === 0 && (parsed ? parsed.success : true);

  console.log(
    `-> [${label}] exit=${run.exitCode} wall=${formatSec(run.wallSec)} rss=${formatMb(run.peakRssMb)} ` +
      `suites=${parsed ? `${parsed.suitesPassed}/${parsed.suitesTotal}` : 'n/a'} ` +
      `tests=${parsed ? `${parsed.testsPassed}/${parsed.testsTotal}` : 'n/a'} ` +
      `snaps=${parsed ? `${parsed.snapshotsPassed}/${parsed.snapshotsTotal}` : 'n/a'}`,
  );

  if (!ok) {
    console.log(run.combinedOutput.split(/\r?\n/).slice(-40).join('\n'));
  }

  return { run, parsed, ok };
}

// 1. Baseline: unmodified react-table Jest (--ci --maxWorkers=1), 17 separate ts.createProgram() boots
console.log('\n=== [Step 1/3] Baseline react-table Jest (--ci --maxWorkers=1, 17x ts.createProgram) ===');
const baseline = runReactTableJest('react-table-baseline-w1');

// 2. Batched static TS conformance: 1x ts.createProgram([src/index.ts]) + 1x react-docgen-typescript FileParser
console.log('\n=== [Step 2/3] Batched static TS conformance (1x ts.createProgram across all 17 components) ===');
const batchedJsonPath = path.join(RESULTS_DIR, 'batched-ts-conformance.json');
if (fs.existsSync(batchedJsonPath)) {
  fs.unlinkSync(batchedJsonPath);
}

const batchedRun = runTimedCommand({
  label: 'react-table-batched-ts-conformance',
  command: process.execPath,
  args: [BATCHED_SCRIPT, `--pkg-dir=${PKG_REL}`, '--tsconfig=tsconfig.spec.json', `--json-out=${batchedJsonPath}`],
  cwd: REPO_ROOT,
});

console.log(batchedRun.stdout.trim());
if (batchedRun.stderr.trim()) {
  console.error(batchedRun.stderr.trim());
}

const batchedParsed = fs.existsSync(batchedJsonPath) ? JSON.parse(fs.readFileSync(batchedJsonPath, 'utf8')) : null;
const batchedOk = batchedRun.exitCode === 0 && batchedParsed !== null && batchedParsed.activeChecksFailed === 0;

// 3. Temporary CI-only patch injecting `disableTypeTests: true` into react-table's isConformant.ts, then restore immediately
console.log('\n=== [Step 3/3] react-table Jest with temporary disableTypeTests: true (--ci --maxWorkers=1) ===');
const originalIsConformant = fs.readFileSync(IS_CONFORMANT_PATH, 'utf8');
if (!originalIsConformant.includes("tsConfig: { configName: 'tsconfig.spec.json' },")) {
  console.error(`Unexpected shape in ${IS_CONFORMANT_PATH}; cannot safely inject disableTypeTests: true.`);
  process.exit(1);
}

const patchedIsConformant = originalIsConformant.replace(
  "tsConfig: { configName: 'tsconfig.spec.json' },",
  "tsConfig: { configName: 'tsconfig.spec.json' },\n    disableTypeTests: true,",
);

let noTypeTests;
try {
  fs.writeFileSync(IS_CONFORMANT_PATH, patchedIsConformant, 'utf8');
  noTypeTests = runReactTableJest('react-table-disableTypeTests-w1');
} finally {
  fs.writeFileSync(IS_CONFORMANT_PATH, originalIsConformant, 'utf8');
  console.log(`Restored ${path.relative(REPO_ROOT, IS_CONFORMANT_PATH)} cleanly.`);
}

const baselineWall = baseline.run.wallSec;
const batchedWall = batchedRun.wallSec;
const noTypeWall = noTypeTests.run.wallSec;
const combinedWall = batchedWall + noTypeWall;
const savedSec = baselineWall - combinedWall;
const savedPct = baselineWall > 0 ? (savedSec / baselineWall) * 100 : 0;
const speedup = combinedWall > 0 ? baselineWall / combinedWall : 0;

const baselineTests = baseline.parsed?.testsPassed ?? 0;
const noTypeTestsPassed = noTypeTests.parsed?.testsPassed ?? 0;
const batchedActivePassed = batchedParsed?.activeChecksPassed ?? 0;
const combinedChecksPassed = noTypeTestsPassed + batchedActivePassed;
const testDelta = combinedChecksPassed - baselineTests;

const lines = [
  '## Job 3: `isConformant` Batched TS Pilot (`react-table`, `--ci --maxWorkers=1`, cold Jest cache per pass)',
  '',
  '| Run | Wall Time | User / Sys | Peak RSS | Suites | Tests / Checks Passed | Snapshots | Status |',
  '| --- | ---: | ---: | ---: | --- | ---: | --- | --- |',
  `| Baseline Jest (17x \`ts.createProgram\`) | ${formatSec(baselineWall)} | ${formatSec(baseline.run.userSec)} / ${formatSec(baseline.run.sysSec)} | ${formatMb(baseline.run.peakRssMb)} | ${baseline.parsed ? `${baseline.parsed.suitesPassed}/${baseline.parsed.suitesTotal}` : 'n/a'} | ${baselineTests} | ${baseline.parsed ? `${baseline.parsed.snapshotsPassed}/${baseline.parsed.snapshotsTotal}` : 'n/a'} | ${baseline.ok ? 'PASS' : `FAIL (${baseline.run.exitCode})`} |`,
  `| Batched static TS checks (1x \`ts.createProgram\`) | ${formatSec(batchedWall)} | ${formatSec(batchedRun.userSec)} / ${formatSec(batchedRun.sysSec)} | ${formatMb(batchedRun.peakRssMb)} | ${batchedParsed ? `${batchedParsed.componentsChecked}/${batchedParsed.componentsDiscovered} comps` : 'n/a'} | ${batchedActivePassed} active (${batchedParsed?.ruleEvaluations ?? 0} evals) | n/a | ${batchedOk ? 'PASS' : `FAIL (${batchedRun.exitCode})`} |`,
  `| Jest with \`disableTypeTests: true\` | ${formatSec(noTypeWall)} | ${formatSec(noTypeTests.run.userSec)} / ${formatSec(noTypeTests.run.sysSec)} | ${formatMb(noTypeTests.run.peakRssMb)} | ${noTypeTests.parsed ? `${noTypeTests.parsed.suitesPassed}/${noTypeTests.parsed.suitesTotal}` : 'n/a'} | ${noTypeTestsPassed} | ${noTypeTests.parsed ? `${noTypeTests.parsed.snapshotsPassed}/${noTypeTests.parsed.snapshotsTotal}` : 'n/a'} | ${noTypeTests.ok ? 'PASS' : `FAIL (${noTypeTests.run.exitCode})`} |`,
  `| **Combined (Batched TS + \`disableTypeTests\` Jest)** | **${formatSec(combinedWall)}** | | | | **${combinedChecksPassed}** (delta vs baseline: ${testDelta >= 0 ? '+' : ''}${testDelta}) | ${noTypeTests.parsed ? `${noTypeTests.parsed.snapshotsPassed}/${noTypeTests.parsed.snapshotsTotal}` : 'n/a'} | **${batchedOk && noTypeTests.ok ? 'PASS' : 'FAIL'}** |`,
  '',
  '### Net Comparison',
  '',
  `- **Baseline wall time:** ${formatSec(baselineWall)} (${baselineTests} Jest tests)`,
  `- **Combined batched wall time:** ${formatSec(combinedWall)} = ${formatSec(batchedWall)} (1x \`ts.createProgram\` + docgen + 4 checks) + ${formatSec(noTypeWall)} (\`disableTypeTests: true\` Jest)`,
  `- **Wall time saved:** **${savedSec >= 0 ? '' : '-'}${Math.abs(savedSec).toFixed(2)}s (${savedPct.toFixed(1)}%)** — **${speedup.toFixed(2)}x** speedup`,
  `- **Check parity:** ${noTypeTestsPassed} Jest tests + ${batchedActivePassed} batched static TS checks = **${combinedChecksPassed}** total (baseline: ${baselineTests}, diff: ${testDelta >= 0 ? '+' : ''}${testDelta})`,
];

if (batchedParsed) {
  const t = batchedParsed.timingsMs;
  lines.push(
    `- **Batched TS breakdown:** discover=${t.discoverMs}ms, \`ts.createProgram\`=${t.createProgramMs}ms, \`react-docgen-typescript\` parse (${batchedParsed.componentsChecked} components)=${t.docgenParseMs}ms, 4-rule checks=${t.checksMs}ms (total internal=${t.totalMs}ms)`,
    `- **Batched TS details:** ${batchedParsed.legacyCallbacksValidated} \`legacyCallbacks\` validated via AST (\`DataGrid\`), ${batchedParsed.omitsSizePropNeedsRender} components requiring DOM \`omits-size-prop\` render`,
  );
}

fs.writeFileSync(
  path.join(RESULTS_DIR, 'isconformant-batched-summary.json'),
  JSON.stringify(
    {
      baseline: { wallSec: baselineWall, peakRssMb: baseline.run.peakRssMb, parsed: baseline.parsed, ok: baseline.ok },
      batched: { wallSec: batchedWall, peakRssMb: batchedRun.peakRssMb, parsed: batchedParsed, ok: batchedOk },
      noTypeTests: {
        wallSec: noTypeWall,
        peakRssMb: noTypeTests.run.peakRssMb,
        parsed: noTypeTests.parsed,
        ok: noTypeTests.ok,
      },
      combinedWallSec: combinedWall,
      savedSec,
      savedPct,
      speedup,
      combinedChecksPassed,
      testDelta,
    },
    null,
    2,
  ),
  'utf8',
);

appendStepSummary(lines.join('\n'));

if (!baseline.ok || !batchedOk || !noTypeTests.ok) {
  process.exit(1);
}
