import { spawnSync } from 'node:child_process';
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
  parseBunTestOutput,
  runTimedCommand,
} from './bench-utils.mjs';

ensureResultsDir();

const versionProc = spawnSync('bun', ['--version'], { encoding: 'utf8' });
if (versionProc.status !== 0) {
  console.error('Bun is not installed or not on PATH.');
  process.exit(1);
}
const bunVersion = (versionProc.stdout ?? '').trim();
console.log(`Detected Bun version: ${bunVersion}`);

const preloadAbsPath = path.join(REPO_ROOT, 'scripts/fork-bench/bun-preload.mjs');
const bunfigDir = path.join(RESULTS_DIR, 'bunfigs');
fs.mkdirSync(bunfigDir, { recursive: true });

function writePackageBunfig(pkg) {
  const pkgAbsDir = path.join(REPO_ROOT, pkg.dir);
  const setupAbsPath = path.join(REPO_ROOT, pkg.setupFile);
  const preloads = [preloadAbsPath];
  if (fs.existsSync(setupAbsPath)) {
    preloads.push(setupAbsPath);
  }

  const toml = [
    `# Auto-generated bunfig for ${pkg.name} benchmark`,
    '[test]',
    'root = "./src"',
    'environment = "jsdom"',
    'clearMocks = true',
    `preload = [${preloads.map(p => JSON.stringify(p)).join(', ')}]`,
    'pathIgnorePatterns = ["**/node_modules/**", "**/lib/**", "**/lib-commonjs/**", "**/dist/**"]',
    '',
  ].join('\n');

  const bunfigPath = path.join(bunfigDir, `bunfig.${pkg.name}.toml`);
  fs.writeFileSync(bunfigPath, toml, 'utf8');
  return { bunfigPath, preloads };
}

const records = [];

for (const pkg of PACKAGES) {
  const pkgAbsDir = path.join(REPO_ROOT, pkg.dir);
  const { bunfigPath, preloads } = writePackageBunfig(pkg);
  const preloadArgs = preloads.flatMap(p => ['--preload', p]);
  const bunArgs = [
    'test',
    `--config=${bunfigPath}`,
    ...preloadArgs,
    '--environment=jsdom',
    '--parallel',
    '--isolate=modules',
    './src',
  ];

  console.log(`\n=== [Bun ${bunVersion} Pilot] ${pkg.name} (bun ${bunArgs.join(' ')}) ===`);

  const run = runTimedCommand({
    label: `bun-${pkg.name}`,
    command: 'bun',
    args: bunArgs,
    cwd: pkgAbsDir,
    env: { CI: 'true' },
  });

  const parsed = parseBunTestOutput(run.combinedOutput);
  const ok = run.exitCode === 0;

  console.log(
    `-> exit=${run.exitCode} wall=${formatSec(run.wallSec)} rss=${formatMb(run.peakRssMb)} ` +
      `pass=${parsed.passed} fail=${parsed.failed} skip=${parsed.skipped} errors=${parsed.errors} ` +
      `files=${parsed.ranFiles ?? 'n/a'}`,
  );

  if (!ok || (parsed.passed === 0 && parsed.failed === 0)) {
    console.log('--- Diagnostic output (first ~40 lines) ---');
    console.log(
      parsed.failureLines.length > 0
        ? parsed.failureLines.join('\n')
        : run.combinedOutput.split(/\r?\n/).slice(0, 40).join('\n'),
    );
  }

  records.push({
    pkg: pkg.name,
    profile: pkg.profile,
    bunfigPath,
    preloadArgs,
    ok,
    exitCode: run.exitCode,
    wallSec: run.wallSec,
    userSec: run.userSec,
    sysSec: run.sysSec,
    peakRssMb: run.peakRssMb,
    parsed,
  });
}

// Snapshot invariance check:
// 1. Verify normal runs left all .snap files untouched.
// 2. Run an untimed `bun test -u` probe on react-table (16 existing .snap files)
//    to inspect exact snapshot format / @griffel/jest-serializer invariance, then restore immediately.
const snapCheckBefore = spawnSync('git', ['status', '--porcelain', '--', '*.snap'], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
});
const dirtyBefore = (snapCheckBefore.stdout ?? '').trim();

const reactTablePkg = PACKAGES.find(p => p.name === 'react-table');
const reactTableRecord = records.find(r => r.pkg === 'react-table');
let snapDiffStat = '';
let snapDiffSample = '';
let snapUpdateExitCode = null;

if (reactTablePkg && reactTableRecord) {
  const pkgAbsDir = path.join(REPO_ROOT, reactTablePkg.dir);
  try {
    const snapProbe = spawnSync(
      'bun',
      [
        'test',
        `--config=${reactTableRecord.bunfigPath}`,
        ...reactTableRecord.preloadArgs,
        '--environment=jsdom',
        '--parallel',
        '--isolate=modules',
        '-u',
        './src',
      ],
      {
        cwd: pkgAbsDir,
        env: { ...process.env, CI: 'true' },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    snapUpdateExitCode = snapProbe.status ?? 1;

    const diffStatProc = spawnSync('git', ['diff', '--stat', '--', `${reactTablePkg.dir}/src/**/*.snap`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    snapDiffStat = (diffStatProc.stdout ?? '').trim();

    if (snapDiffStat) {
      const diffBodyProc = spawnSync('git', ['diff', '--', `${reactTablePkg.dir}/src/**/*.snap`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      snapDiffSample = (diffBodyProc.stdout ?? '').split(/\r?\n/).slice(0, 45).join('\n');
    }
  } finally {
    // Always restore any modified .snap files so the checkout remains clean.
    spawnSync('git', ['checkout', '--', reactTablePkg.dir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
  }
}

const lines = [
  `## Job 2: Bun \`${bunVersion}\` Test Pilot (\`bun test --parallel --isolate=modules\`, \`environment = "jsdom"\`)`,
  '',
  '| Package | Wall Time | Bun Reported | User / Sys | Peak RSS | Pass / Fail / Skip / Err | Files | Exit |',
  '| --- | ---: | ---: | ---: | ---: | --- | ---: | --- |',
];

let totalWall = 0;
for (const r of records) {
  totalWall += r.wallSec ?? 0;
  const p = r.parsed;
  const counts = `${p.passed} / ${p.failed} / ${p.skipped} / ${p.errors}`;
  const cpu = `${formatSec(r.userSec)} / ${formatSec(r.sysSec)}`;
  const status = r.ok ? 'PASS (0)' : `FAIL (${r.exitCode})`;
  lines.push(
    `| \`${r.pkg}\` | ${formatSec(r.wallSec)} | ${formatSec(p.bunReportedSec)} | ${cpu} | ${formatMb(r.peakRssMb)} | ${counts} | ${p.ranFiles ?? 'n/a'} | ${status} |`,
  );
}
lines.push(`| **Total (3 packages)** | **${formatSec(totalWall)}** | | | | | | |`);

lines.push('', '### Snapshot Invariance Check (`react-table`: 16 existing `.snap` files)', '');
lines.push(
  `- Working tree \`.snap\` status after normal \`bun test\` runs: ${dirtyBefore ? `modified (\`${dirtyBefore}\`)` : 'clean (0 changes)'}`,
);
lines.push(`- Untimed \`bun test -u\` probe exit code on \`react-table\`: \`${snapUpdateExitCode}\``);
if (!snapDiffStat) {
  lines.push('- Existing `.snap` diff under `-u`: **0 files changed (100% snapshot invariant)**');
} else {
  lines.push('- Existing `.snap` diff under `-u` (restored via `git checkout`):');
  lines.push('```text');
  lines.push(snapDiffStat);
  lines.push('```');
  if (snapDiffSample) {
    lines.push('First 45 diff lines:');
    lines.push('```diff');
    lines.push(snapDiffSample);
    lines.push('```');
  }
}

lines.push('', '### Failure Diagnostics (first ~30 lines per failing package)', '');
const failing = records.filter(r => !r.ok);
if (failing.length === 0) {
  lines.push('All 3 packages exited 0 with zero test failures.');
} else {
  for (const r of failing) {
    lines.push(
      `#### \`${r.pkg}\` (exit ${r.exitCode}, pass=${r.parsed.passed}, fail=${r.parsed.failed}, errors=${r.parsed.errors})`,
    );
    lines.push('```text');
    lines.push(r.parsed.failureLines.join('\n') || '(no diagnostic output captured)');
    lines.push('```');
    lines.push('');
  }
}

fs.writeFileSync(
  path.join(RESULTS_DIR, 'bun-pilot-summary.json'),
  JSON.stringify({ bunVersion, records, snapUpdateExitCode, snapDiffStat }, null, 2),
  'utf8',
);
appendStepSummary(lines.join('\n'));

// Job 2 is an exploratory compatibility + speed pilot: record full telemetry for all 3 packages without aborting,
// failing only if Bun itself executed zero tests across all 3 packages.
const totalExecuted = records.reduce((acc, r) => acc + (r.parsed.ranTests ?? 0), 0);
if (totalExecuted === 0) {
  console.error('Bun test executed 0 tests across all 3 packages; failing step to flag harness issue.');
  process.exit(1);
}
