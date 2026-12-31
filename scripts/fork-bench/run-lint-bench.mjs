import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PACKAGES,
  REPO_ROOT,
  appendSummary,
  firstLines,
  formatMs,
  formatRss,
  formatSec,
  formatSpeedup,
  runQuick,
  runTimed,
  safeUnlink,
  stripAnsi,
} from './bench-utils.mjs';

const BUN_BIN = process.env.BUN_BIN || 'bun';
const OXLINT_BIN = process.env.OXLINT_BIN || '/tmp/oxlint-bin/node_modules/.bin/oxlint';

const TYPE_AWARE_RULES = [
  '@typescript-eslint/no-deprecated',
  '@fluentui/ban-context-export',
  '@fluentui/no-custom-props-in-intrinsic-slot',
];

/**
 * Parse ESLint's `TIMING=1` stdout table:
 * Rule | Time (ms) | Relative
 * :----|----------:|--------:
 * rule-name | 123.456 | 12.3%
 */
function parseEslintTiming(stdout) {
  const clean = stripAnsi(stdout);
  const rules = [];
  let inTable = false;
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Rule\s*\|\s*Time \(ms\)\s*\|\s*Relative/i.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (/^:-+\|/.test(line)) continue;
    if (!line.includes('|')) {
      if (rules.length > 0) break;
      continue;
    }
    const parts = line.split('|').map(s => s.trim());
    if (parts.length >= 3) {
      const ruleName = parts[0];
      const timeMs = Number.parseFloat(parts[1]);
      const relPct = Number.parseFloat(parts[2].replace('%', ''));
      if (ruleName && !Number.isNaN(timeMs)) {
        rules.push({ rule: ruleName, timeMs, relPct: Number.isNaN(relPct) ? 0 : relPct });
      }
    }
  }
  return rules;
}

function parseOxlintDiagnostics(output) {
  const clean = stripAnsi(output);
  const match = clean.match(/Found\s+(\d+)\s+warnings?\s+and\s+(\d+)\s+errors?/i);
  if (match) {
    const warnings = Number(match[1]);
    const errors = Number(match[2]);
    return { warnings, errors, total: warnings + errors };
  }
  return { warnings: null, errors: null, total: null };
}

function parseBunLintDiagnostics(output) {
  const clean = stripAnsi(output);
  const summary = clean.match(/(\d+)\s+errors?(?:.*?(\d+)\s+warnings?)?/i);
  if (summary) {
    const errors = Number(summary[1]);
    const warnings = summary[2] ? Number(summary[2]) : 0;
    return { warnings, errors, total: warnings + errors };
  }
  const lineMatches = clean.match(/\b(error|warning)\b\s*[\[:(]/gi);
  return { warnings: null, errors: null, total: lineMatches ? lineMatches.length : 0 };
}

function writeScopedEslintConfigs(pkgRoot, createdFiles) {
  const scopedTestsPath = path.join(pkgRoot, '.bench-eslint-scoped-tests.cjs');
  const noTypeInfoPath = path.join(pkgRoot, '.bench-eslint-no-typeinfo.cjs');

  const scopedTestsContent = `// Transient benchmark config: disable projectService on test/spec files only
const baseConfig = require('./eslint.config.cjs');
module.exports = [
  ...baseConfig,
  {
    files: ['**/*.spec.{ts,tsx}', '**/*.test.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    rules: {
      '@typescript-eslint/no-deprecated': 'off',
      '@fluentui/ban-context-export': 'off',
      '@fluentui/no-custom-props-in-intrinsic-slot': 'off',
    },
  },
];
`;

  const noTypeInfoContent = `// Transient benchmark config: disable projectService on all TS/TSX files
const baseConfig = require('./eslint.config.cjs');
module.exports = [
  ...baseConfig,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    rules: {
      '@typescript-eslint/no-deprecated': 'off',
      '@fluentui/ban-context-export': 'off',
      '@fluentui/no-custom-props-in-intrinsic-slot': 'off',
    },
  },
];
`;

  writeFileSync(scopedTestsPath, scopedTestsContent, 'utf8');
  writeFileSync(noTypeInfoPath, noTypeInfoContent, 'utf8');
  createdFiles.push(scopedTestsPath, noTypeInfoPath);
  return { scopedTestsPath, noTypeInfoPath };
}

function main() {
  const createdFiles = [];

  const eslintVer = runQuick('yarn', ['run', '-T', 'eslint', '--version']);
  const bunVer = runQuick(BUN_BIN, ['--version']);
  const oxlintVer = existsSync(OXLINT_BIN)
    ? runQuick(OXLINT_BIN, ['--version'])
    : { status: -1, stdout: 'not installed', stderr: '' };

  const bunLintHelp = runQuick(BUN_BIN, ['lint', '--help']);
  const bunLintHelpText = stripAnsi(`${bunLintHelp.stdout}\n${bunLintHelp.stderr}`).trim();
  const bunLintAvailable =
    bunLintHelp.status === 0 ||
    !/unknown command|command not found|not a bun command|did you mean|script not found|file not found/i.test(
      bunLintHelpText,
    );
  const bunLintHasTypeAwareFlag = /--type-aware\b/.test(bunLintHelpText);

  console.log('=== Tool Versions ===');
  console.log(`Node:   ${process.version}`);
  console.log(`eslint: ${eslintVer.stdout.trim() || eslintVer.stderr.trim()}`);
  console.log(`bun:    ${bunVer.stdout.trim() || bunVer.stderr.trim()}`);
  console.log(`oxlint: ${oxlintVer.stdout.trim() || oxlintVer.stderr.trim()}`);
  console.log(`\n=== bun lint --help (exit=${bunLintHelp.status}, available=${bunLintAvailable}, --type-aware=${bunLintHasTypeAwareFlag}) ===`);
  console.log(firstLines(bunLintHelpText, 20));

  const aggregatedRuleTimes = new Map();
  const packageResults = [];

  try {
    for (const pkg of PACKAGES) {
      const pkgRoot = path.join(REPO_ROOT, pkg.dir);
      const { scopedTestsPath, noTypeInfoPath } = writeScopedEslintConfigs(pkgRoot, createdFiles);

      console.log(`\n=== Benchmarking ${pkg.name} (${pkg.dir}) ===`);

      // 1. Baseline ESLint (exact Nx lint command with TIMING=ALL for full rule attribution)
      const eslintEnv = { ...process.env, TIMING: 'ALL' };
      const eslintBase = runTimed('yarn', ['run', '-T', 'eslint', 'src'], { cwd: pkgRoot, env: eslintEnv });
      const timingRules = parseEslintTiming(eslintBase.stdout);
      let ruleSumMs = 0;
      const typeAwareMs = {};
      for (const name of TYPE_AWARE_RULES) typeAwareMs[name] = 0;

      for (const entry of timingRules) {
        ruleSumMs += entry.timeMs;
        aggregatedRuleTimes.set(entry.rule, (aggregatedRuleTimes.get(entry.rule) || 0) + entry.timeMs);
        if (entry.rule in typeAwareMs) {
          typeAwareMs[entry.rule] += entry.timeMs;
        }
      }

      console.log(
        `  [eslint baseline]      ${formatSec(eslintBase.wallMs)}, rss=${formatRss(eslintBase.peakRssMb)}, exit=${eslintBase.status}, rules=${timingRules.length}, ruleSum=${formatMs(ruleSumMs)}`,
      );
      if (eslintBase.status !== 0) {
        console.log(`    ${firstLines(`${eslintBase.stdout}\n${eslintBase.stderr}`, 6)}`);
      }

      // 2. Scoped ESLint A: projectService=false on *.spec.* / *.test.*
      const eslintScopedTests = runTimed('yarn', ['run', '-T', 'eslint', '-c', scopedTestsPath, 'src'], {
        cwd: pkgRoot,
        env: { ...process.env, TIMING: '1' },
      });
      console.log(
        `  [eslint scoped-tests]  ${formatSec(eslintScopedTests.wallMs)}, rss=${formatRss(eslintScopedTests.peakRssMb)}, exit=${eslintScopedTests.status}`,
      );
      if (eslintScopedTests.status !== 0) {
        console.log(`    ${firstLines(`${eslintScopedTests.stdout}\n${eslintScopedTests.stderr}`, 6)}`);
      }

      // 3. Scoped ESLint B: projectService=false on all TS/TSX (isolates total projectService tax)
      const eslintNoTypeInfo = runTimed('yarn', ['run', '-T', 'eslint', '-c', noTypeInfoPath, 'src'], {
        cwd: pkgRoot,
        env: { ...process.env, TIMING: '1' },
      });
      console.log(
        `  [eslint no-typeinfo]   ${formatSec(eslintNoTypeInfo.wallMs)}, rss=${formatRss(eslintNoTypeInfo.peakRssMb)}, exit=${eslintNoTypeInfo.status}`,
      );
      if (eslintNoTypeInfo.status !== 0) {
        console.log(`    ${firstLines(`${eslintNoTypeInfo.stdout}\n${eslintNoTypeInfo.stderr}`, 6)}`);
      }

      // 4. bun lint
      let bunLint = null;
      let bunLintDiags = null;
      let bunLintTA = null;
      let bunLintTADiags = null;

      if (bunLintAvailable) {
        bunLint = runTimed(BUN_BIN, ['lint', 'src'], { cwd: pkgRoot });
        bunLintDiags = parseBunLintDiagnostics(`${bunLint.stdout}\n${bunLint.stderr}`);
        console.log(
          `  [bun lint]             ${formatSec(bunLint.wallMs)}, rss=${formatRss(bunLint.peakRssMb)}, exit=${bunLint.status}, diags=${bunLintDiags.total}`,
        );
        if (bunLint.status !== 0) {
          console.log(`    ${firstLines(`${bunLint.stdout}\n${bunLint.stderr}`, 5)}`);
        }

        // 5. bun lint --type-aware
        bunLintTA = runTimed(BUN_BIN, ['lint', '--type-aware', 'src'], { cwd: pkgRoot });
        bunLintTADiags = parseBunLintDiagnostics(`${bunLintTA.stdout}\n${bunLintTA.stderr}`);
        console.log(
          `  [bun lint --type-aware] ${formatSec(bunLintTA.wallMs)}, rss=${formatRss(bunLintTA.peakRssMb)}, exit=${bunLintTA.status}, diags=${bunLintTADiags.total}`,
        );
        if (bunLintTA.status !== 0) {
          console.log(`    ${firstLines(`${bunLintTA.stdout}\n${bunLintTA.stderr}`, 5)}`);
        }
      }

      // 6. oxlint
      const oxlint = runTimed(OXLINT_BIN, ['src'], { cwd: pkgRoot });
      const oxlintDiags = parseOxlintDiagnostics(`${oxlint.stdout}\n${oxlint.stderr}`);
      console.log(
        `  [oxlint]               ${formatSec(oxlint.wallMs)}, rss=${formatRss(oxlint.peakRssMb)}, exit=${oxlint.status}, diags=${oxlintDiags.total ?? 'n/a'} (w=${oxlintDiags.warnings}, e=${oxlintDiags.errors})`,
      );

      packageResults.push({
        name: pkg.name,
        eslintBase,
        timingRules,
        ruleSumMs,
        typeAwareMs,
        eslintScopedTests,
        eslintNoTypeInfo,
        bunLint,
        bunLintDiags,
        bunLintTA,
        bunLintTADiags,
        oxlint,
        oxlintDiags,
      });
    }

    // Aggregate totals
    const sum = fn => packageResults.reduce((acc, r) => acc + fn(r), 0);
    const max = fn => Math.max(...packageResults.map(fn));

    const totBaseMs = sum(r => r.eslintBase.wallMs);
    const totScopedTestsMs = sum(r => r.eslintScopedTests.wallMs);
    const totNoTypeInfoMs = sum(r => r.eslintNoTypeInfo.wallMs);
    const totBunMs = bunLintAvailable ? sum(r => r.bunLint?.wallMs ?? 0) : null;
    const totBunTAMs = bunLintAvailable ? sum(r => r.bunLintTA?.wallMs ?? 0) : null;
    const totOxlintMs = sum(r => r.oxlint.wallMs);
    const totRuleSumMs = sum(r => r.ruleSumMs);

    const lines = [];
    lines.push('## Job 2: Lint Benchmark (`eslint` vs Scoped `eslint` vs `bun lint` vs `oxlint`)');
    lines.push('');
    lines.push(`- **Runner:** ${os.cpus().length} vCPUs, ${(os.totalmem() / 1024 ** 3).toFixed(1)} GiB RAM`);
    lines.push(`- **Versions:** Node \`${process.version}\` | \`eslint\` \`${eslintVer.stdout.trim()}\` | \`bun\` \`${bunVer.stdout.trim()}\` | \`oxlint\` \`${oxlintVer.stdout.trim()}\``);
    lines.push(`- **\`bun lint\` availability:** \`${bunLintAvailable}\` (\`--type-aware\` in \`--help\`: \`${bunLintHasTypeAwareFlag}\`).`);
    lines.push('');

    lines.push('### Per-Package Wall Time & Peak RSS (`src`)');
    lines.push('');
    lines.push(
      '| Package | `eslint` (baseline) | `eslint` (no `projectService` on tests) | `eslint` (no `projectService` at all) | `bun lint` | `bun lint --type-aware` | `oxlint` |',
    );
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');

    for (const r of packageResults) {
      const baseCell = `${formatSec(r.eslintBase.wallMs)} (${formatRss(r.eslintBase.peakRssMb)}, exit ${r.eslintBase.status})`;
      const stCell = `${formatSec(r.eslintScopedTests.wallMs)} (${formatSpeedup(r.eslintBase.wallMs, r.eslintScopedTests.wallMs)}, exit ${r.eslintScopedTests.status})`;
      const ntiCell = `${formatSec(r.eslintNoTypeInfo.wallMs)} (${formatSpeedup(r.eslintBase.wallMs, r.eslintNoTypeInfo.wallMs)}, exit ${r.eslintNoTypeInfo.status})`;
      const blCell = bunLintAvailable
        ? `${formatSec(r.bunLint.wallMs)} (${formatRss(r.bunLint.peakRssMb)}, exit ${r.bunLint.status}, ${r.bunLintDiags.total}d)`
        : 'unavailable';
      const bltaCell = bunLintAvailable
        ? `${formatSec(r.bunLintTA.wallMs)} (${formatRss(r.bunLintTA.peakRssMb)}, exit ${r.bunLintTA.status}, ${r.bunLintTADiags.total}d)`
        : 'unavailable';
      const oxCell = `${formatSec(r.oxlint.wallMs)} (${formatRss(r.oxlint.peakRssMb)}, exit ${r.oxlint.status}, ${r.oxlintDiags.total ?? '?'}d)`;
      lines.push(`| \`${r.name}\` | ${baseCell} | ${stCell} | ${ntiCell} | ${blCell} | ${bltaCell} | ${oxCell} |`);
    }

    lines.push(
      `| **Total (5 pkgs)** | **${formatSec(totBaseMs)}** (peak ${formatRss(max(r => r.eslintBase.peakRssMb ?? 0))}) | **${formatSec(totScopedTestsMs)}** (${formatSpeedup(totBaseMs, totScopedTestsMs)}) | **${formatSec(totNoTypeInfoMs)}** (${formatSpeedup(totBaseMs, totNoTypeInfoMs)}) | **${bunLintAvailable ? `${formatSec(totBunMs)} (${formatSpeedup(totBaseMs, totBunMs)})` : 'unavailable'}** | **${bunLintAvailable ? `${formatSec(totBunTAMs)} (${formatSpeedup(totBaseMs, totBunTAMs)})` : 'unavailable'}** | **${formatSec(totOxlintMs)}** (${formatSpeedup(totBaseMs, totOxlintMs)}, peak ${formatRss(max(r => r.oxlint.peakRssMb ?? 0))}) |`,
    );
    lines.push('');

    // ESLint TIMING breakdown: 3 type-aware rules vs all other rules vs parser/projectService/startup overhead
    const typeAwareTotals = {};
    let typeAwareSumMs = 0;
    for (const ruleName of TYPE_AWARE_RULES) {
      const ms = aggregatedRuleTimes.get(ruleName) || 0;
      typeAwareTotals[ruleName] = ms;
      typeAwareSumMs += ms;
    }
    const otherRulesMs = Math.max(0, totRuleSumMs - typeAwareSumMs);
    const nonRuleOverheadMs = Math.max(0, totBaseMs - totRuleSumMs);

    lines.push('### ESLint `TIMING=ALL` Cost Decomposition (Aggregated Across 5 Packages)');
    lines.push('');
    lines.push('| Component | Time | Share of Baseline Wall |');
    lines.push('| --- | ---: | ---: |');
    lines.push(`| Total Baseline Wall (\`yarn run -T eslint src\`, 5 pkgs) | ${formatSec(totBaseMs)} | 100.0% |`);
    lines.push(`| Parser + \`projectService\` + Config + Yarn/Node Startup (\`wall - sum(rules)\`) | ${formatSec(nonRuleOverheadMs)} | ${((nonRuleOverheadMs / totBaseMs) * 100).toFixed(1)}% |`);
    lines.push(`| All 3 Type-Aware Rules Combined | ${formatMs(typeAwareSumMs)} | ${((typeAwareSumMs / totBaseMs) * 100).toFixed(1)}% |`);
    for (const ruleName of TYPE_AWARE_RULES) {
      lines.push(`| &nbsp;&nbsp;↳ \`${ruleName}\` | ${formatMs(typeAwareTotals[ruleName])} | ${((typeAwareTotals[ruleName] / totBaseMs) * 100).toFixed(1)}% |`);
    }
    lines.push(`| All Other ESLint Rules Combined | ${formatSec(otherRulesMs)} | ${((otherRulesMs / totBaseMs) * 100).toFixed(1)}% |`);
    lines.push(`| Measured \`projectService: true\` Net Wall Tax (\`baseline - no-typeinfo\`) | ${formatSec(totBaseMs - totNoTypeInfoMs)} | ${(((totBaseMs - totNoTypeInfoMs) / totBaseMs) * 100).toFixed(1)}% |`);
    lines.push(`| Measured Savings from Disabling \`projectService\` on Tests Only | ${formatSec(totBaseMs - totScopedTestsMs)} | ${(((totBaseMs - totScopedTestsMs) / totBaseMs) * 100).toFixed(1)}% |`);
    lines.push('');

    // Top 10 slowest ESLint rules across the 5 packages
    const sortedRules = [...aggregatedRuleTimes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    lines.push('### Top 10 Slowest ESLint Rules (Aggregated Across 5 Packages)');
    lines.push('');
    lines.push('| Rank | Rule | Total Rule Time | Share of Rule Time | Share of Wall Time |');
    lines.push('| ---: | --- | ---: | ---: | ---: |');
    sortedRules.forEach(([rule, ms], idx) => {
      const ruleShare = totRuleSumMs > 0 ? `${((ms / totRuleSumMs) * 100).toFixed(1)}%` : 'n/a';
      const wallShare = totBaseMs > 0 ? `${((ms / totBaseMs) * 100).toFixed(1)}%` : 'n/a';
      lines.push(`| ${idx + 1} | \`${rule}\` | ${formatMs(ms)} | ${ruleShare} | ${wallShare} |`);
    });
    lines.push('');

    lines.push('### Rule Coverage Caveat (Why Raw Speed Ratios Are Not 1:1 Drop-In Replacements)');
    lines.push('');
    lines.push(
      'Built-in native linters (`bun lint`, `oxlint`) only evaluate their built-in rule sets and do **not** execute Fluent UI\'s custom ESLint plugins and rules:',
    );
    lines.push('- `@fluentui/*` custom rules (`ban-context-export`, `no-custom-props-in-intrinsic-slot`, `ban-instanceof-html-element`, `no-context-default-value`, `ban-imports`, `no-restricted-imports`, React cross-version type restrictions)');
    lines.push('- `@fluentui/react-components/enforce-use-client`');
    lines.push('- `@griffel/*` (`hook-naming`, `no-shorthands`, `pseudo-element-naming`, `styles-file`)');
    lines.push('- `@rnx-kit/no-export-all`');
    lines.push('- `eslint-plugin-compat` (browser matrix enforcement) and React Compiler rules from `eslint-plugin-react-hooks`');
    lines.push('');

    appendSummary(lines.join('\n'));
  } finally {
    for (const f of createdFiles) {
      safeUnlink(f);
    }
  }
}

main();
