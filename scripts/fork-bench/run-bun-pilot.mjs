import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  PACKAGES,
  REPO_ROOT,
  RESULTS_DIR,
  appendStepSummary,
  categorizeBunFailures,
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

// Reference Jest baseline from ubuntu-24.04 run 52986978519 (Job 1 & Job 3) for side-by-side comparison.
const JEST_BASELINE_REF = {
  'react-button': {
    w1WallSec: 25.61,
    w1RssMb: 1896.1,
    w2WallSec: 18.12,
    w2RssMb: 1257.4,
    totalTests: 240,
    passedTests: 227,
    skippedTests: 13,
  },
  'react-table': {
    w1WallSec: 79.04,
    w1RssMb: 2431.3,
    w2WallSec: 54.91,
    w2RssMb: 2497.8,
    w1BatchedWallSec: 34.03,
    totalTests: 599,
    passedTests: 599,
    skippedTests: 0,
  },
  'react-headless-components-preview': {
    w1WallSec: 165.37,
    w1RssMb: 2378.9,
    w2WallSec: 96.58,
    w2RssMb: 1752.5,
    totalTests: 3386,
    passedTests: 3382,
    skippedTests: 4,
  },
};

const preloadAbsPath = path.join(REPO_ROOT, 'scripts/fork-bench/bun-preload.mjs');
const batchedScriptPath = path.join(REPO_ROOT, 'scripts/fork-bench/batched-ts-conformance.mjs');
const bunfigDir = path.join(RESULTS_DIR, 'bunfigs');
fs.mkdirSync(bunfigDir, { recursive: true });

function writePackageBunfig(pkg) {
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

// Temporary CI-only patching of src/testing/isConformant.ts (always restored in finally).
const COMPONENT_PATH_TARGET = "componentPath: require.main?.filename.replace('.test', ''),";
const COMPONENT_PATH_REPLACEMENT = [
  'componentPath:',
  '      (globalThis as { __fluentBunResolveComponentPath?: (f?: string) => string | undefined })',
  '        .__fluentBunResolveComponentPath?.(require.main?.filename) ??',
  "      (require.main?.filename ?? expect.getState?.()?.testPath)?.replace('.test', ''),",
].join('\n');
const TS_CONFIG_TARGET = "tsConfig: { configName: 'tsconfig.spec.json' },";

const originalIsConformantContents = new Map();

function getIsConformantPath(pkg) {
  return path.join(REPO_ROOT, pkg.dir, 'src/testing/isConformant.ts');
}

function captureOriginalIsConformant(pkg) {
  const filePath = getIsConformantPath(pkg);
  if (!originalIsConformantContents.has(filePath)) {
    originalIsConformantContents.set(filePath, fs.readFileSync(filePath, 'utf8'));
  }
  return originalIsConformantContents.get(filePath);
}

function applyIsConformantPatch(pkg, { disableTypeTests = false } = {}) {
  const filePath = getIsConformantPath(pkg);
  const original = captureOriginalIsConformant(pkg);

  if (!original.includes(COMPONENT_PATH_TARGET)) {
    throw new Error(`Unexpected componentPath expression in ${path.relative(REPO_ROOT, filePath)}`);
  }

  let patched = original.replace(COMPONENT_PATH_TARGET, COMPONENT_PATH_REPLACEMENT);

  if (disableTypeTests) {
    if (!patched.includes(TS_CONFIG_TARGET)) {
      throw new Error(`Unexpected tsConfig expression in ${path.relative(REPO_ROOT, filePath)}`);
    }
    if (!patched.includes('disableTypeTests: true')) {
      patched = patched.replace(TS_CONFIG_TARGET, `${TS_CONFIG_TARGET}\n    disableTypeTests: true,`);
    }
  }

  fs.writeFileSync(filePath, patched, 'utf8');
}

function restoreIsConformant(pkg) {
  const filePath = getIsConformantPath(pkg);
  if (originalIsConformantContents.has(filePath)) {
    fs.writeFileSync(filePath, originalIsConformantContents.get(filePath), 'utf8');
  }
}

function restoreAllIsConformant() {
  for (const [filePath, content] of originalIsConformantContents.entries()) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

function formatSpeedup(baseSec, candidateSec) {
  if (!baseSec || !candidateSec || candidateSec <= 0) {
    return 'n/a';
  }
  return `${(baseSec / candidateSec).toFixed(2)}x`;
}

function runBunPackagePass({ pkg, label, bunfigPath, preloadArgs }) {
  const pkgAbsDir = path.join(REPO_ROOT, pkg.dir);
  const bunArgs = [
    'test',
    `--config=${bunfigPath}`,
    ...preloadArgs,
    '--environment=jsdom',
    '--parallel',
    '--isolate=modules',
    './src',
  ];

  console.log(`\n=== [Bun ${bunVersion} | ${label}] ${pkg.name} (bun ${bunArgs.join(' ')}) ===`);

  const run = runTimedCommand({
    label,
    command: 'bun',
    args: bunArgs,
    cwd: pkgAbsDir,
    env: { CI: 'true' },
  });

  const parsed = parseBunTestOutput(run.combinedOutput);
  const categorized = categorizeBunFailures(run.combinedOutput);
  const ok = run.exitCode === 0;

  const ref = JEST_BASELINE_REF[pkg.name];
  const parityNote = ref ? ` (Jest ref: ${ref.totalTests})` : '';
  const sourceNote =
    categorized.componentPathSources.length > 0 ? categorized.componentPathSources.join(', ') : 'none observed';

  console.log(
    `-> exit=${run.exitCode} wall=${formatSec(run.wallSec)} rss=${formatMb(run.peakRssMb)} ` +
      `ran=${parsed.ranTests}${parityNote} pass=${parsed.passed} fail=${parsed.failed} skip=${parsed.skipped} ` +
      `errors=${parsed.errors} files=${parsed.ranFiles ?? 'n/a'} componentPath=[${sourceNote}]`,
  );

  if (Object.keys(categorized.counts).length > 0) {
    console.log(`-> Failure categories: ${JSON.stringify(categorized.counts)}`);
  }

  return {
    pkg: pkg.name,
    label,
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
    categorized,
  };
}

const bunConfigs = new Map();
for (const pkg of PACKAGES) {
  const { bunfigPath, preloads } = writePackageBunfig(pkg);
  bunConfigs.set(pkg.name, { bunfigPath, preloadArgs: preloads.flatMap(p => ['--preload', p]) });
  captureOriginalIsConformant(pkg);
}

const passARecords = [];
let dirtyBefore = '';
let snapDiffStat = '';
let snapDiffSample = '';
let snapUpdateExitCode = null;
let snapGriffelAddedLines = 0;
let snapEscapeStringLines = 0;

let batchedRun = null;
let batchedParsed = null;
let batchedOk = false;
let passBRecord = null;

const reactTablePkg = PACKAGES.find(p => p.name === 'react-table');

try {
  // === Pass A: Full Bun 1.5 with isConformant ENABLED across all 3 packages ===
  for (const pkg of PACKAGES) {
    applyIsConformantPatch(pkg, { disableTypeTests: false });
  }

  for (const pkg of PACKAGES) {
    const cfg = bunConfigs.get(pkg.name);
    const rec = runBunPackagePass({
      pkg,
      label: `bun-passA-${pkg.name}`,
      bunfigPath: cfg.bunfigPath,
      preloadArgs: cfg.preloadArgs,
    });
    passARecords.push(rec);
  }

  // === Snapshot invariance check on react-table (16 existing .snap files) ===
  const snapCheckBefore = spawnSync('git', ['status', '--porcelain', '--', '*.snap'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  dirtyBefore = (snapCheckBefore.stdout ?? '').trim();

  if (reactTablePkg) {
    const cfg = bunConfigs.get(reactTablePkg.name);
    const pkgAbsDir = path.join(REPO_ROOT, reactTablePkg.dir);
    try {
      const snapProbe = spawnSync(
        'bun',
        [
          'test',
          `--config=${cfg.bunfigPath}`,
          ...cfg.preloadArgs,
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
        const diffLines = (diffBodyProc.stdout ?? '').split(/\r?\n/);
        snapDiffSample = diffLines.slice(0, 45).join('\n');
        for (const line of diffLines) {
          if (line.startsWith('+') && !line.startsWith('+++')) {
            if (/___[a-z0-9]{7}/i.test(line)) {
              snapGriffelAddedLines++;
            }
          }
          if (line.startsWith('-') && !line.startsWith('---') && line.includes('\\"')) {
            snapEscapeStringLines++;
          }
        }
      }
    } finally {
      spawnSync('git', ['checkout', '--', `${reactTablePkg.dir}/src`], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
    }
  }

  // === Pass B on react-table: Batched static TS conformance + Bun 1.5 with disableTypeTests: true ===
  if (reactTablePkg) {
    // Ensure clean original isConformant.ts before running batched static TS checks.
    restoreIsConformant(reactTablePkg);

    console.log('\n=== [Bun Pass B | Step 1/2] Batched static TS conformance (react-table, 1x ts.createProgram) ===');
    const batchedJsonPath = path.join(RESULTS_DIR, 'bun-passB-batched-ts-conformance.json');
    if (fs.existsSync(batchedJsonPath)) {
      fs.unlinkSync(batchedJsonPath);
    }

    batchedRun = runTimedCommand({
      label: 'bun-passB-batched-ts-conformance',
      command: process.execPath,
      args: [
        batchedScriptPath,
        `--pkg-dir=${reactTablePkg.dir}`,
        '--tsconfig=tsconfig.spec.json',
        `--json-out=${batchedJsonPath}`,
      ],
      cwd: REPO_ROOT,
    });
    console.log(batchedRun.stdout.trim());
    if (batchedRun.stderr.trim()) {
      console.error(batchedRun.stderr.trim());
    }
    batchedParsed = fs.existsSync(batchedJsonPath) ? JSON.parse(fs.readFileSync(batchedJsonPath, 'utf8')) : null;
    batchedOk = batchedRun.exitCode === 0 && batchedParsed !== null && batchedParsed.activeChecksFailed === 0;

    console.log('\n=== [Bun Pass B | Step 2/2] react-table Bun 1.5 with disableTypeTests: true ===');
    applyIsConformantPatch(reactTablePkg, { disableTypeTests: true });
    const cfg = bunConfigs.get(reactTablePkg.name);
    passBRecord = runBunPackagePass({
      pkg: reactTablePkg,
      label: 'bun-passB-react-table-disableTypeTests',
      bunfigPath: cfg.bunfigPath,
      preloadArgs: cfg.preloadArgs,
    });
  }
} finally {
  restoreAllIsConformant();
  console.log('Restored all temporary src/testing/isConformant.ts patches cleanly.');
}

// === Build Markdown Summary & Diagnostics ===
const reactTablePassA = passARecords.find(r => r.pkg === 'react-table');
const batchedWallSec = batchedRun?.wallSec ?? 0;
const passBWallSec = passBRecord?.wallSec ?? 0;
const passBCombinedWallSec = batchedWallSec + passBWallSec;
const batchedActivePassed = batchedParsed?.activeChecksPassed ?? 0;
const passBCombinedRan = (passBRecord?.parsed?.ranTests ?? 0) + batchedActivePassed;
const passBCombinedPassed = (passBRecord?.parsed?.passed ?? 0) + batchedActivePassed;

const lines = [
  `## Job 2: Bun \`${bunVersion}\` Apples-to-Apples Pilot (\`isConformant\` Enabled + Griffel DOM Serializer + Pass B Batched TS)`,
  '',
  '### Side-by-Side Comparison: Jest (`ubuntu-24.04` ref run `52986978519`) vs Bun 1.5 Pass A (full) vs Pass B (Batched TS + Bun 1.5)',
  '',
  '| Package | Jest w1 | Jest w2 | Bun 1.5 Full (Pass A) | Speedup vs w1 / w2 | Bun 1.5 + Batched TS (Pass B) | Speedup vs w1 / w2 | Test Parity (Bun / Jest) |',
  '| --- | ---: | ---: | ---: | --- | ---: | --- | --- |',
];

let totalJestW1 = 0;
let totalJestW2 = 0;
let totalBunPassA = 0;
let totalBunRan = 0;
let totalJestTests = 0;

for (const r of passARecords) {
  const ref = JEST_BASELINE_REF[r.pkg];
  totalJestW1 += ref.w1WallSec;
  totalJestW2 += ref.w2WallSec;
  totalBunPassA += r.wallSec ?? 0;
  totalBunRan += r.parsed.ranTests ?? 0;
  totalJestTests += ref.totalTests;

  const spA = `${formatSpeedup(ref.w1WallSec, r.wallSec)} / ${formatSpeedup(ref.w2WallSec, r.wallSec)}`;
  const isTable = r.pkg === 'react-table' && passBRecord && batchedRun;
  const passBCol = isTable
    ? `${formatSec(passBCombinedWallSec)} (${formatSec(batchedWallSec)} TS + ${formatSec(passBWallSec)} Bun)`
    : '—';
  const spB = isTable
    ? `${formatSpeedup(ref.w1WallSec, passBCombinedWallSec)} / ${formatSpeedup(ref.w2WallSec, passBCombinedWallSec)}`
    : '—';
  const parity = `${r.parsed.ranTests} / ${ref.totalTests}`;

  lines.push(
    `| \`${r.pkg}\` | ${formatSec(ref.w1WallSec)} | ${formatSec(ref.w2WallSec)} | ${formatSec(r.wallSec)} | ${spA} | ${passBCol} | ${spB} | ${parity} |`,
  );
}

lines.push(
  `| **Total (3 packages)** | **${formatSec(totalJestW1)}** | **${formatSec(totalJestW2)}** | **${formatSec(totalBunPassA)}** | **${formatSpeedup(totalJestW1, totalBunPassA)} / ${formatSpeedup(totalJestW2, totalBunPassA)}** | — | — | **${totalBunRan} / ${totalJestTests}** |`,
);

lines.push(
  '',
  '### Detailed Bun 1.5 Telemetry (Pass A Full + Pass B `react-table` Batched TS)',
  '',
  '| Run | Wall Time | Bun Reported | User / Sys | Peak RSS | Pass / Fail / Skip / Err | Total Ran | Files | `componentPath` Source | Exit |',
  '| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- | --- |',
);

const allBunRecords = [...passARecords];
if (passBRecord) {
  allBunRecords.push(passBRecord);
}

for (const r of allBunRecords) {
  const p = r.parsed;
  const counts = `${p.passed} / ${p.failed} / ${p.skipped} / ${p.errors}`;
  const cpu = `${formatSec(r.userSec)} / ${formatSec(r.sysSec)}`;
  const src = r.categorized.componentPathSources.join(', ') || 'none';
  const status = r.ok ? 'PASS (0)' : `FAIL (${r.exitCode})`;
  lines.push(
    `| \`${r.label}\` | ${formatSec(r.wallSec)} | ${formatSec(p.bunReportedSec)} | ${cpu} | ${formatMb(r.peakRssMb)} | ${counts} | ${p.ranTests} | ${p.ranFiles ?? 'n/a'} | \`${src}\` | ${status} |`,
  );
}

if (batchedRun && passBRecord && reactTablePassA) {
  const rtRef = JEST_BASELINE_REF['react-table'];
  lines.push(
    '',
    '### Pass B Ceiling: `react-table` Batched TS + Bun 1.5 (`disableTypeTests: true`)',
    '',
    `- **Batched static TS conformance (1x \`ts.createProgram\`):** ${formatSec(batchedWallSec)}, Peak RSS ${formatMb(batchedRun.peakRssMb)}, ${batchedActivePassed} active checks (${batchedParsed?.ruleEvaluations ?? 0} evals), status=${batchedOk ? 'PASS' : `FAIL (${batchedRun.exitCode})`}`,
    `- **Bun 1.5 with \`disableTypeTests: true\`:** ${formatSec(passBWallSec)}, Peak RSS ${formatMb(passBRecord.peakRssMb)}, ${passBRecord.parsed.passed} pass / ${passBRecord.parsed.failed} fail (${passBRecord.parsed.ranTests} ran)`,
    `- **Combined Pass B wall time:** **${formatSec(passBCombinedWallSec)}** vs Jest w1 (${formatSec(rtRef.w1WallSec)}, **${formatSpeedup(rtRef.w1WallSec, passBCombinedWallSec)}**), vs Jest w2 (${formatSec(rtRef.w2WallSec)}, **${formatSpeedup(rtRef.w2WallSec, passBCombinedWallSec)}**), vs Jest w1+Batched (${formatSec(rtRef.w1BatchedWallSec)}, **${formatSpeedup(rtRef.w1BatchedWallSec, passBCombinedWallSec)}**), vs Bun Pass A (${formatSec(reactTablePassA.wallSec)}, **${formatSpeedup(reactTablePassA.wallSec, passBCombinedWallSec)}**)`,
    `- **Check parity:** ${passBRecord.parsed.ranTests} Bun tests + ${batchedActivePassed} batched TS checks = **${passBCombinedRan}** total (${passBCombinedPassed} passed; Jest baseline: ${rtRef.totalTests})`,
  );
  if (batchedParsed?.timingsMs) {
    const t = batchedParsed.timingsMs;
    lines.push(
      `- **Batched TS internal timings:** discover=${t.discoverMs}ms, \`ts.createProgram\`=${t.createProgramMs}ms, docgen=${t.docgenParseMs}ms, 4-rule checks=${t.checksMs}ms`,
    );
  }
}

lines.push('', '### Snapshot Invariance Check (`react-table`: 16 existing `.snap` files)', '');
lines.push(
  `- Working tree \`.snap\` status after normal \`bun test\` runs: ${dirtyBefore ? `modified (\`${dirtyBefore}\`)` : 'clean (0 changes)'}`,
);
lines.push(`- Untimed \`bun test -u\` probe exit code on \`react-table\`: \`${snapUpdateExitCode}\``);
if (!snapDiffStat) {
  lines.push('- Existing `.snap` diff under `-u`: **0 files changed (100% snapshot invariant)**');
} else {
  lines.push(
    `- Diff classification: **${snapGriffelAddedLines}** added lines with Griffel tokens (\`___...\`), **${snapEscapeStringLines}** removed lines with Jest 28 \`escapeString\` quotes (\`\\"\`)`,
  );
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

const CATEGORIES = [
  'snapshot-escapeString',
  'snapshot-griffel',
  'snapshot-other',
  'overridesWin',
  'isConformant-componentPath',
  'isConformant-other',
  'functional-other',
];

lines.push(
  '',
  '### Categorized Failure Diagnostics',
  '',
  '| Run | `snapshot-escapeString` | `snapshot-griffel` | `snapshot-other` | `overridesWin` | `isConformant-path` | `isConformant-other` | `functional-other` | Total Categorized |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
);

for (const r of allBunRecords) {
  const c = r.categorized.counts;
  const cols = CATEGORIES.map(cat => c[cat] ?? 0);
  const totalCat = r.categorized.records.length;
  lines.push(`| \`${r.label}\` | ${cols.join(' | ')} | ${totalCat} |`);
}

for (const r of allBunRecords) {
  if (r.ok && r.categorized.records.length === 0) {
    continue;
  }

  const nonEscape = r.categorized.records.filter(rec => rec.category !== 'snapshot-escapeString');
  const escapeOnly = r.categorized.records.filter(rec => rec.category === 'snapshot-escapeString');

  lines.push(
    '',
    `#### \`${r.label}\` (exit ${r.exitCode}, pass=${r.parsed.passed}, fail=${r.parsed.failed}, errors=${r.parsed.errors})`,
  );

  if (escapeOnly.length > 0) {
    lines.push(
      `- **\`snapshot-escapeString\` (${escapeOnly.length}):** Jest 28 \`escapeString: true\` vs Bun modern unescaped snapshot strings (e.g., \`${escapeOnly[0].title}\`).`,
    );
  }

  if (nonEscape.length === 0) {
    if (escapeOnly.length > 0) {
      lines.push('- **Non-`escapeString` failures:** 0');
    } else {
      lines.push('```text');
      lines.push(r.parsed.failureLines.join('\n') || '(no diagnostic output captured)');
      lines.push('```');
    }
  } else {
    lines.push(`- **Non-\`escapeString\` failures (${nonEscape.length}, showing up to 15):**`);
    lines.push('```text');
    for (const rec of nonEscape.slice(0, 15)) {
      lines.push(`[${rec.category}] ${rec.file ?? '(unknown file)'} :: ${rec.title}`);
      for (const detailLine of rec.lines.slice(0, 8)) {
        lines.push(`  ${detailLine}`);
      }
    }
    lines.push('```');
  }
}

fs.writeFileSync(
  path.join(RESULTS_DIR, 'bun-pilot-summary.json'),
  JSON.stringify(
    {
      bunVersion,
      jestBaselineRef: JEST_BASELINE_REF,
      passA: passARecords.map(r => ({
        pkg: r.pkg,
        label: r.label,
        ok: r.ok,
        exitCode: r.exitCode,
        wallSec: r.wallSec,
        userSec: r.userSec,
        sysSec: r.sysSec,
        peakRssMb: r.peakRssMb,
        parsed: r.parsed,
        failureCounts: r.categorized.counts,
        componentPathSources: r.categorized.componentPathSources,
      })),
      passB: passBRecord
        ? {
            batchedWallSec,
            batchedPeakRssMb: batchedRun?.peakRssMb ?? null,
            batchedOk,
            batchedParsed,
            bunWallSec: passBWallSec,
            bunPeakRssMb: passBRecord.peakRssMb,
            bunOk: passBRecord.ok,
            bunExitCode: passBRecord.exitCode,
            bunParsed: passBRecord.parsed,
            bunFailureCounts: passBRecord.categorized.counts,
            combinedWallSec: passBCombinedWallSec,
            combinedRan: passBCombinedRan,
            combinedPassed: passBCombinedPassed,
          }
        : null,
      snapshotProbe: {
        dirtyBefore,
        snapUpdateExitCode,
        snapDiffStat,
        snapGriffelAddedLines,
        snapEscapeStringLines,
      },
    },
    null,
    2,
  ),
  'utf8',
);
appendStepSummary(lines.join('\n'));

// Exploratory compatibility + speed pilot: fail only if Bun itself executed zero tests across all 3 packages.
const totalExecuted = passARecords.reduce((acc, r) => acc + (r.parsed.ranTests ?? 0), 0);
if (totalExecuted === 0) {
  console.error('Bun test executed 0 tests across all 3 packages; failing step to flag harness issue.');
  process.exit(1);
}

