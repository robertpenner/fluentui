import fs from 'node:fs';
import path from 'node:path';
import {
  PACKAGES,
  REPO_ROOT,
  RESULTS_DIR,
  appendStepSummary,
  ensureResultsDir,
  formatMb,
  formatSec,
  parseJestJsonReport,
  runTimedCommand,
} from './bench-utils.mjs';

const WORKER_COUNTS = [1, 2];
const jestBin = path.join(REPO_ROOT, 'node_modules', 'jest', 'bin', 'jest.js');

if (!fs.existsSync(jestBin)) {
  console.error(`Jest binary not found at ${jestBin}. Run yarn install first.`);
  process.exit(1);
}

ensureResultsDir();

const records = [];
let anyFailure = false;

for (const pkg of PACKAGES) {
  const pkgAbsDir = path.join(REPO_ROOT, pkg.dir);
  const cacheDir = path.join(pkgAbsDir, 'node_modules', '.cache', 'jest');

  for (const maxWorkers of WORKER_COUNTS) {
    // Clear Jest cache before each timed pass so maxWorkers=1 and maxWorkers=2 start from identical cold state.
    fs.rmSync(cacheDir, { recursive: true, force: true });

    const jsonOutPath = path.join(RESULTS_DIR, `jest-${pkg.name}-w${maxWorkers}.json`);
    if (fs.existsSync(jsonOutPath)) {
      fs.unlinkSync(jsonOutPath);
    }

    console.log(`\n=== [Jest Baseline] ${pkg.name} (--ci --maxWorkers=${maxWorkers}) ===`);
    const run = runTimedCommand({
      label: `jest-${pkg.name}-w${maxWorkers}`,
      command: process.execPath,
      args: [
        jestBin,
        '--config',
        'jest.config.cjs',
        '--ci',
        `--maxWorkers=${maxWorkers}`,
        '--json',
        `--outputFile=${jsonOutPath}`,
      ],
      cwd: pkgAbsDir,
      env: { CI: 'true' },
    });

    const parsed = parseJestJsonReport(jsonOutPath);
    const ok = run.exitCode === 0 && (parsed ? parsed.success : true);
    if (!ok) {
      anyFailure = true;
    }

    console.log(
      `-> exit=${run.exitCode} wall=${formatSec(run.wallSec)} rss=${formatMb(run.peakRssMb)} ` +
        `suites=${parsed ? `${parsed.suitesPassed}/${parsed.suitesTotal}` : 'n/a'} ` +
        `tests=${parsed ? `${parsed.testsPassed}/${parsed.testsTotal}` : 'n/a'} ` +
        `snaps=${parsed ? `${parsed.snapshotsPassed}/${parsed.snapshotsTotal}` : 'n/a'}`,
    );

    if (!ok) {
      console.log('--- Failure tail (last 40 lines) ---');
      console.log(run.combinedOutput.split(/\r?\n/).slice(-40).join('\n'));
    }

    records.push({
      pkg: pkg.name,
      profile: pkg.profile,
      maxWorkers,
      ok,
      exitCode: run.exitCode,
      wallSec: run.wallSec,
      userSec: run.userSec,
      sysSec: run.sysSec,
      peakRssMb: run.peakRssMb,
      parsed,
    });
  }
}

const byPkg = new Map();
for (const r of records) {
  if (!byPkg.has(r.pkg)) {
    byPkg.set(r.pkg, {});
  }
  byPkg.get(r.pkg)[r.maxWorkers] = r;
}

const lines = [
  '## Job 1: Jest Baseline (`--ci --maxWorkers=1` vs `--ci --maxWorkers=2`, cold cache per pass)',
  '',
  '| Package | Workers | Wall Time | User / Sys | Peak RSS | Suites (Pass/Fail/Total) | Tests (Pass/Fail/Skip/Total) | Snapshots (Pass/Total) | Status |',
  '| --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- |',
];

for (const r of records) {
  const p = r.parsed;
  const suites = p ? `${p.suitesPassed} / ${p.suitesFailed} / ${p.suitesTotal}` : 'n/a';
  const tests = p ? `${p.testsPassed} / ${p.testsFailed} / ${p.testsSkipped} / ${p.testsTotal}` : 'n/a';
  const snaps = p ? `${p.snapshotsPassed} / ${p.snapshotsTotal}` : 'n/a';
  const cpu = `${formatSec(r.userSec)} / ${formatSec(r.sysSec)}`;
  const status = r.ok ? 'PASS' : `FAIL (exit ${r.exitCode})`;
  lines.push(
    `| \`${r.pkg}\` | ${r.maxWorkers} | ${formatSec(r.wallSec)} | ${cpu} | ${formatMb(r.peakRssMb)} | ${suites} | ${tests} | ${snaps} | ${status} |`,
  );
}

lines.push('', '### Paired Worker Scaling (`maxWorkers=1` -> `maxWorkers=2`)', '');
lines.push('| Package | `maxWorkers=1` | `maxWorkers=2` | Speedup | Delta |');
lines.push('| --- | ---: | ---: | ---: | ---: |');

let totalW1 = 0;
let totalW2 = 0;
for (const pkg of PACKAGES) {
  const pair = byPkg.get(pkg.name);
  const w1 = pair?.[1]?.wallSec ?? 0;
  const w2 = pair?.[2]?.wallSec ?? 0;
  totalW1 += w1;
  totalW2 += w2;
  const speedup = w2 > 0 ? `${(w1 / w2).toFixed(2)}x` : 'n/a';
  const delta = `${w2 - w1 >= 0 ? '+' : ''}${(w2 - w1).toFixed(2)}s`;
  lines.push(`| \`${pkg.name}\` | ${formatSec(w1)} | ${formatSec(w2)} | ${speedup} | ${delta} |`);
}

const totalSpeedup = totalW2 > 0 ? `${(totalW1 / totalW2).toFixed(2)}x` : 'n/a';
const totalDelta = `${totalW2 - totalW1 >= 0 ? '+' : ''}${(totalW2 - totalW1).toFixed(2)}s`;
lines.push(
  `| **Total (3 packages)** | **${formatSec(totalW1)}** | **${formatSec(totalW2)}** | **${totalSpeedup}** | **${totalDelta}** |`,
);

fs.writeFileSync(path.join(RESULTS_DIR, 'jest-baseline-summary.json'), JSON.stringify(records, null, 2), 'utf8');
appendStepSummary(lines.join('\n'));

if (anyFailure) {
  process.exit(1);
}
