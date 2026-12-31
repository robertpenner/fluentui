import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PACKAGES,
  REPO_ROOT,
  appendSummary,
  firstLines,
  formatRss,
  formatSec,
  formatSpeedup,
  runQuick,
  runTimed,
  safeUnlink,
  stripAnsi,
} from './bench-utils.mjs';

const TSC_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
const TSGO_BIN = process.env.TSGO_BIN || '/tmp/tsgo-bin/node_modules/.bin/tsgo';
const BUN_BIN = process.env.BUN_BIN || 'bun';
const CONFIGS = ['tsconfig.lib.json', 'tsconfig.spec.json'];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function countTsDiagnostics(output) {
  const clean = stripAnsi(output);
  const tsErrors = clean.match(/error TS\d+:/g);
  if (tsErrors) return tsErrors.length;
  const genericErrors = clean.match(/^\s*error\b/gim);
  return genericErrors ? genericErrors.length : 0;
}

/**
 * Synthesize a transient alias-free tsconfig inside `<pkgRoot>` matching
 * Fluent UI's `TypeCheckExecutor` semantics (`--baseUrl <pkgRoot>` nullifying
 * root `tsconfig.base.json` `paths` so `@fluentui/*` resolves via built `.d.ts`
 * in `node_modules`), without relying on deprecated `baseUrl`.
 */
function writeTransientNoPathsTsconfig(pkgRoot, configName, opts = {}) {
  const baseTsConfig = readJson(path.join(REPO_ROOT, 'tsconfig.base.json'));
  const pkgTsConfig = readJson(path.join(pkgRoot, 'tsconfig.json'));
  const targetTsConfig = readJson(path.join(pkgRoot, configName));

  const mergedOptions = {
    ...(baseTsConfig.compilerOptions || {}),
    ...(pkgTsConfig.compilerOptions || {}),
    ...(targetTsConfig.compilerOptions || {}),
  };

  delete mergedOptions.baseUrl;
  delete mergedOptions.paths;
  delete mergedOptions.rootDir;
  delete mergedOptions.declaration;
  delete mergedOptions.declarationDir;
  delete mergedOptions.outDir;
  delete mergedOptions.inlineSources;
  delete mergedOptions.sourceMap;

  mergedOptions.noEmit = true;

  // Re-anchor typeRoots from tsconfig.base.json (repo root) relative to pkgRoot
  // unless targetTsConfig explicitly overrode typeRoots.
  if (!targetTsConfig.compilerOptions?.typeRoots) {
    mergedOptions.typeRoots = [
      path.relative(pkgRoot, path.join(REPO_ROOT, 'node_modules/@types')),
      path.relative(pkgRoot, path.join(REPO_ROOT, 'typings')),
    ];
  }

  if (opts.moduleResolution) {
    mergedOptions.moduleResolution = opts.moduleResolution;
    if (opts.moduleResolution === 'bundler' && String(mergedOptions.module || '').toLowerCase() === 'commonjs') {
      mergedOptions.module = 'esnext';
    }
  }
  if (opts.ignoreDeprecations) {
    mergedOptions.ignoreDeprecations = opts.ignoreDeprecations;
  }

  const transient = {
    compilerOptions: mergedOptions,
    include: targetTsConfig.include ?? [],
    exclude: targetTsConfig.exclude ?? baseTsConfig.exclude ?? ['node_modules'],
  };

  const outPath = path.join(pkgRoot, `.bench-${opts.tag || 'nopaths'}-${configName}`);
  writeFileSync(outPath, `${JSON.stringify(transient, null, 2)}\n`, 'utf8');
  return outPath;
}

function cleanupTransientConfigs(paths) {
  for (const p of paths) {
    safeUnlink(p);
  }
}

function probeTsgo(samplePkgRoot, createdFiles) {
  const probes = [];
  const rawLib = path.join(samplePkgRoot, 'tsconfig.lib.json');

  // Probe 1: exact TypeCheckExecutor flags (--baseUrl <pkgRoot>)
  const p1 = runTimed(TSGO_BIN, ['-p', rawLib, '--noEmit', '--baseUrl', samplePkgRoot]);
  probes.push({
    mode: 'raw-with-baseUrl',
    description: 'tsgo -p tsconfig.lib.json --noEmit --baseUrl <pkgRoot>',
    ...p1,
    errors: countTsDiagnostics(`${p1.stdout}\n${p1.stderr}`),
  });

  // Probe 2: transient alias-free tsconfig (no baseUrl, no paths)
  const noPathsLib = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', { tag: 'tsgo-nopaths' });
  createdFiles.push(noPathsLib);
  const p2 = runTimed(TSGO_BIN, ['-p', noPathsLib, '--noEmit']);
  probes.push({
    mode: 'nopaths',
    description: 'tsgo -p <transient-nopaths> --noEmit (baseUrl & paths stripped)',
    ...p2,
    errors: countTsDiagnostics(`${p2.stdout}\n${p2.stderr}`),
  });

  // Probe 3: transient alias-free + moduleResolution: bundler (in case TS 7 rejects "node")
  const bundlerLib = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', {
    tag: 'tsgo-bundler',
    moduleResolution: 'bundler',
  });
  createdFiles.push(bundlerLib);
  const p3 = runTimed(TSGO_BIN, ['-p', bundlerLib, '--noEmit']);
  probes.push({
    mode: 'nopaths-bundler',
    description: 'tsgo -p <transient-nopaths+bundler> --noEmit',
    ...p3,
    errors: countTsDiagnostics(`${p3.stdout}\n${p3.stderr}`),
  });

  // Probe 4: transient alias-free + ignoreDeprecations: "6.0"
  const ignLib = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', {
    tag: 'tsgo-ign6',
    ignoreDeprecations: '6.0',
  });
  createdFiles.push(ignLib);
  const p4 = runTimed(TSGO_BIN, ['-p', ignLib, '--noEmit']);
  probes.push({
    mode: 'nopaths-ignoreDeprecations',
    description: 'tsgo -p <transient-nopaths+ignoreDeprecations:6.0> --noEmit',
    ...p4,
    errors: countTsDiagnostics(`${p4.stdout}\n${p4.stderr}`),
  });

  const winner =
    probes.find(p => p.status === 0) ||
    [...probes].sort((a, b) => a.errors - b.errors || a.wallMs - b.wallMs)[0];

  return { probes, selectedMode: winner.mode, selectedDescription: winner.description };
}

function buildTsgoCommand(mode, pkgRoot, configName, createdFiles) {
  const rawPath = path.join(pkgRoot, configName);
  if (mode === 'raw-with-baseUrl') {
    return { cmd: TSGO_BIN, args: ['-p', rawPath, '--noEmit', '--baseUrl', pkgRoot], cwd: REPO_ROOT };
  }
  const opts =
    mode === 'nopaths-bundler'
      ? { tag: 'tsgo', moduleResolution: 'bundler' }
      : mode === 'nopaths-ignoreDeprecations'
        ? { tag: 'tsgo', ignoreDeprecations: '6.0' }
        : { tag: 'tsgo' };
  const tmpPath = writeTransientNoPathsTsconfig(pkgRoot, configName, opts);
  createdFiles.push(tmpPath);
  return { cmd: TSGO_BIN, args: ['-p', tmpPath, '--noEmit'], cwd: REPO_ROOT };
}

function probeBunCheck(samplePkgRoot, createdFiles) {
  const helpRes = runQuick(BUN_BIN, ['check', '--help']);
  const helpText = `${helpRes.stdout}\n${helpRes.stderr}`.trim();
  const helpClean = stripAnsi(helpText);

  const looksUnsupported =
    helpRes.status !== 0 &&
    /unknown command|command not found|not a bun command|did you mean|file not found|script not found/i.test(helpClean);

  if (looksUnsupported) {
    return {
      available: false,
      helpRes,
      helpText: helpClean,
      probes: [],
      selectedMode: 'unavailable',
      selectedDescription: 'bun check subcommand not available in installed Bun version',
    };
  }

  const probes = [];
  const rawLib = path.join(samplePkgRoot, 'tsconfig.lib.json');
  const noPathsLib = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', { tag: 'bun-nopaths' });
  createdFiles.push(noPathsLib);
  const bundlerLib = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', {
    tag: 'bun-bundler',
    moduleResolution: 'bundler',
  });
  createdFiles.push(bundlerLib);

  // Detect whether help mentions -p / --project / --tsconfig
  const projectFlag = helpClean.includes('--project')
    ? '--project'
    : helpClean.includes('-p')
      ? '-p'
      : helpClean.includes('--tsconfig')
        ? '--tsconfig'
        : '-p';

  const candidates = [
    {
      mode: 'raw-with-baseUrl',
      description: `bun check ${projectFlag} tsconfig.lib.json --noEmit --baseUrl <pkgRoot>`,
      args: ['check', projectFlag, rawLib, '--noEmit', '--baseUrl', samplePkgRoot],
      cwd: samplePkgRoot,
    },
    {
      mode: 'raw-project',
      description: `bun check ${projectFlag} tsconfig.lib.json`,
      args: ['check', projectFlag, rawLib],
      cwd: samplePkgRoot,
    },
    {
      mode: 'nopaths',
      description: `bun check ${projectFlag} <transient-nopaths>`,
      args: ['check', projectFlag, noPathsLib],
      cwd: samplePkgRoot,
    },
    {
      mode: 'nopaths-bundler',
      description: `bun check ${projectFlag} <transient-nopaths+bundler>`,
      args: ['check', projectFlag, bundlerLib],
      cwd: samplePkgRoot,
    },
    {
      mode: 'cwd-default',
      description: 'bun check (default in package cwd)',
      args: ['check'],
      cwd: samplePkgRoot,
    },
  ];

  for (const cand of candidates) {
    const res = runTimed(BUN_BIN, cand.args, { cwd: cand.cwd });
    probes.push({
      mode: cand.mode,
      description: cand.description,
      projectFlag,
      ...res,
      errors: countTsDiagnostics(`${res.stdout}\n${res.stderr}`),
    });
  }

  const winner =
    probes.find(p => p.status === 0) ||
    [...probes].sort((a, b) => a.errors - b.errors || a.wallMs - b.wallMs)[0];

  return {
    available: true,
    helpRes,
    helpText: helpClean,
    projectFlag,
    probes,
    selectedMode: winner.mode,
    selectedDescription: winner.description,
  };
}

function buildBunCheckCommand(bunProbe, pkgRoot, configName, createdFiles) {
  const rawPath = path.join(pkgRoot, configName);
  const flag = bunProbe.projectFlag || '-p';
  switch (bunProbe.selectedMode) {
    case 'raw-with-baseUrl':
      return { cmd: BUN_BIN, args: ['check', flag, rawPath, '--noEmit', '--baseUrl', pkgRoot], cwd: pkgRoot };
    case 'raw-project':
      return { cmd: BUN_BIN, args: ['check', flag, rawPath], cwd: pkgRoot };
    case 'nopaths': {
      const tmpPath = writeTransientNoPathsTsconfig(pkgRoot, configName, { tag: 'bun' });
      createdFiles.push(tmpPath);
      return { cmd: BUN_BIN, args: ['check', flag, tmpPath], cwd: pkgRoot };
    }
    case 'nopaths-bundler': {
      const tmpPath = writeTransientNoPathsTsconfig(pkgRoot, configName, {
        tag: 'bun',
        moduleResolution: 'bundler',
      });
      createdFiles.push(tmpPath);
      return { cmd: BUN_BIN, args: ['check', flag, tmpPath], cwd: pkgRoot };
    }
    default:
      return { cmd: BUN_BIN, args: ['check'], cwd: pkgRoot };
  }
}

function main() {
  const createdFiles = [];
  const samplePkgRoot = path.join(REPO_ROOT, PACKAGES[0].dir);

  const tscVer = runQuick(TSC_BIN, ['--version']);
  const bunVer = runQuick(BUN_BIN, ['--version']);
  const tsgoVer = existsSync(TSGO_BIN) ? runQuick(TSGO_BIN, ['--version']) : { status: -1, stdout: 'not installed', stderr: '' };

  console.log('=== Tool Versions ===');
  console.log(`Node: ${process.version}`);
  console.log(`tsc:  ${tscVer.stdout.trim() || tscVer.stderr.trim()}`);
  console.log(`bun:  ${bunVer.stdout.trim() || bunVer.stderr.trim()}`);
  console.log(`tsgo: ${tsgoVer.stdout.trim() || tsgoVer.stderr.trim()}`);
  console.log(`Host: ${os.cpus().length} CPUs, ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`);

  try {
    // Sanity check: confirm our transient alias-free tsconfig also passes cleanly under baseline tsc
    const tscSanityPath = writeTransientNoPathsTsconfig(samplePkgRoot, 'tsconfig.lib.json', { tag: 'tsc-sanity' });
    createdFiles.push(tscSanityPath);
    const tscSanity = runTimed(TSC_BIN, ['-p', tscSanityPath, '--pretty', '--noEmit']);
    console.log(
      `\n[Sanity] tsc on react-utilities transient alias-free tsconfig.lib.json: exit=${tscSanity.status}, errors=${countTsDiagnostics(
        `${tscSanity.stdout}\n${tscSanity.stderr}`,
      )}, wall=${formatSec(tscSanity.wallMs)}`,
    );

    console.log('\n=== Probing tsgo on react-utilities ===');
    const tsgoProbe = probeTsgo(samplePkgRoot, createdFiles);
    for (const p of tsgoProbe.probes) {
      console.log(`  [tsgo probe: ${p.mode}] exit=${p.status} errors=${p.errors} wall=${formatSec(p.wallMs)}`);
      if (p.status !== 0) {
        console.log(`    output:\n${firstLines(`${p.stdout}\n${p.stderr}`, 6)}`);
      }
    }
    console.log(`  -> Selected tsgo mode: ${tsgoProbe.selectedMode} (${tsgoProbe.selectedDescription})`);

    console.log('\n=== Probing bun check on react-utilities ===');
    const bunProbe = probeBunCheck(samplePkgRoot, createdFiles);
    console.log(`  [bun check --help] exit=${bunProbe.helpRes.status}`);
    console.log(`  ${firstLines(bunProbe.helpText, 15)}`);
    for (const p of bunProbe.probes) {
      console.log(`  [bun check probe: ${p.mode}] exit=${p.status} errors=${p.errors} wall=${formatSec(p.wallMs)}`);
      if (p.status !== 0) {
        console.log(`    output:\n${firstLines(`${p.stdout}\n${p.stderr}`, 6)}`);
      }
    }
    console.log(`  -> Selected bun check mode: ${bunProbe.selectedMode} (${bunProbe.selectedDescription})`);

    // Benchmark all 5 packages across tsconfig.lib.json + tsconfig.spec.json
    const results = [];

    for (const pkg of PACKAGES) {
      const pkgRoot = path.join(REPO_ROOT, pkg.dir);
      const pkgEntry = {
        name: pkg.name,
        dir: pkg.dir,
        tsc: { runs: [], totalMs: 0, maxRssMb: 0, errors: 0, allZero: true },
        bun: { runs: [], totalMs: 0, maxRssMb: 0, errors: 0, allZero: true, available: bunProbe.available },
        tsgo: { runs: [], totalMs: 0, maxRssMb: 0, errors: 0, allZero: true },
      };

      console.log(`\n=== Benchmarking ${pkg.name} (${pkg.dir}) ===`);

      for (const configName of CONFIGS) {
        const rawConfigPath = path.join(pkgRoot, configName);

        // 1. Baseline tsc (exact TypeCheckExecutor invocation)
        const tscRes = runTimed(TSC_BIN, ['-p', rawConfigPath, '--pretty', '--noEmit', '--baseUrl', pkgRoot]);
        const tscErrs = countTsDiagnostics(`${tscRes.stdout}\n${tscRes.stderr}`);
        pkgEntry.tsc.runs.push({ configName, ...tscRes, errors: tscErrs });
        pkgEntry.tsc.totalMs += tscRes.wallMs;
        pkgEntry.tsc.maxRssMb = Math.max(pkgEntry.tsc.maxRssMb, tscRes.peakRssMb ?? 0);
        pkgEntry.tsc.errors += tscErrs;
        if (tscRes.status !== 0) pkgEntry.tsc.allZero = false;
        console.log(
          `  [tsc]       ${configName}: ${formatSec(tscRes.wallMs)}, rss=${formatRss(tscRes.peakRssMb)}, exit=${tscRes.status}, errs=${tscErrs}`,
        );
        if (tscRes.status !== 0) {
          console.log(`    ${firstLines(`${tscRes.stdout}\n${tscRes.stderr}`, 6)}`);
        }

        // 2. bun check
        if (bunProbe.available) {
          const bunCmd = buildBunCheckCommand(bunProbe, pkgRoot, configName, createdFiles);
          const bunRes = runTimed(bunCmd.cmd, bunCmd.args, { cwd: bunCmd.cwd });
          const bunErrs = countTsDiagnostics(`${bunRes.stdout}\n${bunRes.stderr}`);
          pkgEntry.bun.runs.push({ configName, ...bunRes, errors: bunErrs });
          pkgEntry.bun.totalMs += bunRes.wallMs;
          pkgEntry.bun.maxRssMb = Math.max(pkgEntry.bun.maxRssMb, bunRes.peakRssMb ?? 0);
          pkgEntry.bun.errors += bunErrs;
          if (bunRes.status !== 0) pkgEntry.bun.allZero = false;
          console.log(
            `  [bun check] ${configName}: ${formatSec(bunRes.wallMs)}, rss=${formatRss(bunRes.peakRssMb)}, exit=${bunRes.status}, errs=${bunErrs}`,
          );
          if (bunRes.status !== 0) {
            console.log(`    ${firstLines(`${bunRes.stdout}\n${bunRes.stderr}`, 6)}`);
          }
        }

        // 3. tsgo
        const tsgoCmd = buildTsgoCommand(tsgoProbe.selectedMode, pkgRoot, configName, createdFiles);
        const tsgoRes = runTimed(tsgoCmd.cmd, tsgoCmd.args, { cwd: tsgoCmd.cwd });
        const tsgoErrs = countTsDiagnostics(`${tsgoRes.stdout}\n${tsgoRes.stderr}`);
        pkgEntry.tsgo.runs.push({ configName, ...tsgoRes, errors: tsgoErrs });
        pkgEntry.tsgo.totalMs += tsgoRes.wallMs;
        pkgEntry.tsgo.maxRssMb = Math.max(pkgEntry.tsgo.maxRssMb, tsgoRes.peakRssMb ?? 0);
        pkgEntry.tsgo.errors += tsgoErrs;
        if (tsgoRes.status !== 0) pkgEntry.tsgo.allZero = false;
        console.log(
          `  [tsgo]      ${configName}: ${formatSec(tsgoRes.wallMs)}, rss=${formatRss(tsgoRes.peakRssMb)}, exit=${tsgoRes.status}, errs=${tsgoErrs}`,
        );
        if (tsgoRes.status !== 0) {
          console.log(`    ${firstLines(`${tsgoRes.stdout}\n${tsgoRes.stderr}`, 6)}`);
        }
      }

      results.push(pkgEntry);
    }

    // Correctness invariant check: inject 1 deliberate TS error in react-utilities
    console.log('\n=== Correctness Invariant Check (react-utilities/src/index.ts) ===');
    const targetFile = path.join(samplePkgRoot, 'src', 'index.ts');
    const invariant = { tsc: null, bun: null, tsgo: null };
    try {
      appendFileSync(targetFile, '\nexport const __benchTypeErr: number = "bad";\n', 'utf8');

      const rawLib = path.join(samplePkgRoot, 'tsconfig.lib.json');
      const tscInv = runTimed(TSC_BIN, ['-p', rawLib, '--pretty', '--noEmit', '--baseUrl', samplePkgRoot]);
      const tscOut = stripAnsi(`${tscInv.stdout}\n${tscInv.stderr}`);
      invariant.tsc = {
        status: tscInv.status,
        detected: tscInv.status !== 0 && /__benchTypeErr|TS2322|not assignable/i.test(tscOut),
        snippet: firstLines(tscOut, 4),
      };

      if (bunProbe.available) {
        const bunCmd = buildBunCheckCommand(bunProbe, samplePkgRoot, 'tsconfig.lib.json', createdFiles);
        const bunInv = runTimed(bunCmd.cmd, bunCmd.args, { cwd: bunCmd.cwd });
        const bunOut = stripAnsi(`${bunInv.stdout}\n${bunInv.stderr}`);
        invariant.bun = {
          status: bunInv.status,
          detected: bunInv.status !== 0 && /__benchTypeErr|TS2322|not assignable/i.test(bunOut),
          snippet: firstLines(bunOut, 4),
        };
      } else {
        invariant.bun = { status: null, detected: false, snippet: 'bun check unavailable' };
      }

      const tsgoCmd = buildTsgoCommand(tsgoProbe.selectedMode, samplePkgRoot, 'tsconfig.lib.json', createdFiles);
      const tsgoInv = runTimed(tsgoCmd.cmd, tsgoCmd.args, { cwd: tsgoCmd.cwd });
      const tsgoOut = stripAnsi(`${tsgoInv.stdout}\n${tsgoInv.stderr}`);
      invariant.tsgo = {
        status: tsgoInv.status,
        detected: tsgoInv.status !== 0 && /__benchTypeErr|TS2322|not assignable/i.test(tsgoOut),
        snippet: firstLines(tsgoOut, 4),
      };
    } finally {
      const restoreRes = runQuick('git', ['checkout', '--', path.relative(REPO_ROOT, targetFile)]);
      console.log(`  Restored ${path.relative(REPO_ROOT, targetFile)} via git checkout (exit=${restoreRes.status})`);
    }

    // Build Markdown Summary
    const sumTscMs = results.reduce((acc, r) => acc + r.tsc.totalMs, 0);
    const sumBunMs = results.reduce((acc, r) => acc + r.bun.totalMs, 0);
    const sumTsgoMs = results.reduce((acc, r) => acc + r.tsgo.totalMs, 0);
    const maxTscRss = Math.max(...results.map(r => r.tsc.maxRssMb));
    const maxBunRss = Math.max(...results.map(r => r.bun.maxRssMb));
    const maxTsgoRss = Math.max(...results.map(r => r.tsgo.maxRssMb));

    const lines = [];
    lines.push('## Job 1: Typecheck Benchmark (`tsc` vs `bun check` vs `tsgo`)');
    lines.push('');
    lines.push(`- **Runner:** ${os.cpus().length} vCPUs, ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`);
    lines.push(`- **Versions:** Node \`${process.version}\` | \`tsc\` \`${tscVer.stdout.trim()}\` | \`bun\` \`${bunVer.stdout.trim()}\` | \`tsgo\` \`${tsgoVer.stdout.trim()}\``);
    lines.push('- **Scope:** `tsconfig.lib.json` + `tsconfig.spec.json` per package (10 tsconfigs across 5 stratified v9 packages, after pre-building all 5 packages and transitive dependencies; `tsconfig.cy.json` excluded for uniform cross-package comparison).');
    lines.push(`- **Baseline \`tsc\`:** exact \`TypeCheckExecutor\` invocation (\`tsc -p <ref> --pretty --noEmit --baseUrl <pkgRoot>\`). Transient alias-free sanity check under \`tsc\` on \`react-utilities/tsconfig.lib.json\`: exit \`${tscSanity.status}\` (${formatSec(tscSanity.wallMs)}).`);
    lines.push(`- **Selected \`tsgo\` mode:** \`${tsgoProbe.selectedMode}\` (\`${tsgoProbe.selectedDescription}\`).`);
    lines.push(`- **Selected \`bun check\` mode:** \`${bunProbe.selectedMode}\` (\`${bunProbe.selectedDescription}\`).`);
    lines.push('');

    lines.push('### Aggregated Per-Package Wall Time & Peak RSS (`lib + spec`)');
    lines.push('');
    lines.push('| Package | `tsc` Wall | `tsc` RSS | `bun check` Wall | `bun check` vs `tsc` | `bun check` RSS / Errs | `tsgo` Wall | `tsgo` vs `tsc` | `tsgo` RSS / Errs |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');

    for (const r of results) {
      const bunCellWall = bunProbe.available ? formatSec(r.bun.totalMs) : 'n/a';
      const bunCellSpd = bunProbe.available ? formatSpeedup(r.tsc.totalMs, r.bun.totalMs) : 'n/a';
      const bunCellRss = bunProbe.available ? `${formatRss(r.bun.maxRssMb)} / ${r.bun.errors}e (${r.bun.allZero ? 'ok' : 'fail'})` : 'unavailable';
      const tsgoCellRss = `${formatRss(r.tsgo.maxRssMb)} / ${r.tsgo.errors}e (${r.tsgo.allZero ? 'ok' : 'fail'})`;
      lines.push(
        `| \`${r.name}\` | ${formatSec(r.tsc.totalMs)} | ${formatRss(r.tsc.maxRssMb)} | ${bunCellWall} | ${bunCellSpd} | ${bunCellRss} | ${formatSec(r.tsgo.totalMs)} | ${formatSpeedup(r.tsc.totalMs, r.tsgo.totalMs)} | ${tsgoCellRss} |`,
      );
    }

    lines.push(
      `| **Total (5 pkgs)** | **${formatSec(sumTscMs)}** | **${formatRss(maxTscRss)}** | **${bunProbe.available ? formatSec(sumBunMs) : 'n/a'}** | **${bunProbe.available ? formatSpeedup(sumTscMs, sumBunMs) : 'n/a'}** | **${bunProbe.available ? formatRss(maxBunRss) : 'unavailable'}** | **${formatSec(sumTsgoMs)}** | **${formatSpeedup(sumTscMs, sumTsgoMs)}** | **${formatRss(maxTsgoRss)}** |`,
    );
    lines.push('');

    lines.push('### Per-Config Breakdown (`tsconfig.lib.json` vs `tsconfig.spec.json`)');
    lines.push('');
    lines.push('| Package | Config | `tsc` | `bun check` | `tsgo` |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const r of results) {
      for (let i = 0; i < CONFIGS.length; i++) {
        const cfg = CONFIGS[i];
        const t = r.tsc.runs[i];
        const b = r.bun.runs[i];
        const g = r.tsgo.runs[i];
        const bStr = b ? `${formatSec(b.wallMs)} (exit ${b.status}, ${b.errors}e)` : 'n/a';
        lines.push(
          `| \`${r.name}\` | \`${cfg}\` | ${formatSec(t.wallMs)} (exit ${t.status}, ${t.errors}e) | ${bStr} | ${formatSec(g.wallMs)} (exit ${g.status}, ${g.errors}e) |`,
        );
      }
    }
    lines.push('');

    lines.push('### Compatibility Probe Log (`react-utilities/tsconfig.lib.json`)');
    lines.push('');
    lines.push('| Tool | Probe Mode | Exit | Errors | Wall |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const p of tsgoProbe.probes) {
      lines.push(`| \`tsgo\` | \`${p.mode}\` | ${p.status} | ${p.errors} | ${formatSec(p.wallMs)} |`);
    }
    if (bunProbe.probes.length > 0) {
      for (const p of bunProbe.probes) {
        lines.push(`| \`bun check\` | \`${p.mode}\` | ${p.status} | ${p.errors} | ${formatSec(p.wallMs)} |`);
      }
    } else {
      lines.push(`| \`bun check\` | \`--help\` | ${bunProbe.helpRes.status} | n/a | n/a |`);
    }
    lines.push('');

    lines.push('### Correctness Invariant Check (`const __benchTypeErr: number = "bad";` in `react-utilities/src/index.ts`)');
    lines.push('');
    lines.push('| Tool | Exit Code | Caught Type Error | Diagnostic Excerpt |');
    lines.push('| --- | ---: | :---: | --- |');
    for (const [label, inv] of [
      ['`tsc`', invariant.tsc],
      ['`bun check`', invariant.bun],
      ['`tsgo`', invariant.tsgo],
    ]) {
      const excerpt = (inv?.snippet || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, 140);
      lines.push(`| ${label} | ${inv?.status ?? 'n/a'} | ${inv?.detected ? 'PASS' : 'FAIL'} | \`${excerpt}\` |`);
    }
    lines.push('');

    appendSummary(lines.join('\n'));

    // Fail the job only if baseline tsc or tsgo failed the correctness invariant
    if (!invariant.tsc?.detected) {
      console.error('ERROR: Baseline tsc did not catch the injected TypeScript error.');
      process.exitCode = 1;
    }
    if (!invariant.tsgo?.detected) {
      console.error('ERROR: tsgo did not catch the injected TypeScript error.');
      process.exitCode = 1;
    }
    if (bunProbe.available && bunProbe.selectedMode !== 'unavailable' && !invariant.bun?.detected) {
      console.error('WARNING: bun check was available but did not catch the injected TypeScript error.');
    }
  } finally {
    cleanupTransientConfigs(createdFiles);
  }
}

main();
