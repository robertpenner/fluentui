import { type ExecutorContext, type TaskGraph } from '@nx/devkit';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { batchLint } from './batch-executor';
import lintExecutor from './executor';

const REPO_ROOT = resolve(__dirname, '../../../../..');

describe('Lint Batch Executor (real ESLint integration)', () => {
  let tempWorkspace: string;

  beforeEach(() => {
    tempWorkspace = mkdtempSync(join(tmpdir(), 'fluent-eslint-batch-int-'));
    writeFileSync(join(tempWorkspace, 'package.json'), JSON.stringify({ name: 'temp-workspace', private: true }));

    // Permissive root config: if ESLint fails to resolve each project's nested config from file path
    // (`--flag v10_config_lookup_from_file`), both projects would spuriously pass under this config.
    writeFileSync(join(tempWorkspace, 'eslint.config.js'), 'module.exports = [];\n');

    const repoNodeModules = join(REPO_ROOT, 'node_modules');
    if (!existsSync(join(repoNodeModules, 'eslint', 'bin', 'eslint.js'))) {
      throw new Error(`Expected workspace eslint installation at ${repoNodeModules}`);
    }
    symlinkSync(repoNodeModules, join(tempWorkspace, 'node_modules'), 'junction');

    // Project A forbids `no-console` and allows `no-debugger`.
    const pkgARoot = join(tempWorkspace, 'packages/react-components/pkg-a/library');
    mkdirSync(join(pkgARoot, 'src'), { recursive: true });
    writeFileSync(
      join(pkgARoot, 'eslint.config.js'),
      'module.exports = [{ rules: { "no-console": "error", "no-debugger": "off" } }];\n',
    );
    writeFileSync(join(pkgARoot, 'src/index.js'), 'debugger;\nexport const a = 1;\n');

    // Project B forbids `no-debugger` and allows `no-console`.
    const pkgBRoot = join(tempWorkspace, 'packages/react-components/pkg-b/library');
    mkdirSync(join(pkgBRoot, 'src'), { recursive: true });
    writeFileSync(
      join(pkgBRoot, 'eslint.config.js'),
      'module.exports = [{ rules: { "no-debugger": "error", "no-console": "off" } }];\n',
    );
    writeFileSync(join(pkgBRoot, 'src/index.js'), 'debugger;\nconsole.log("allowed in pkg-b");\n');
  });

  afterEach(() => {
    rmSync(tempWorkspace, { recursive: true, force: true });
  });

  it('discovers distinct nested eslint.config.js files from workspace root and matches standalone results', async () => {
    const projectsConfigurations = {
      version: 2,
      projects: {
        'pkg-a': { root: 'packages/react-components/pkg-a/library' },
        'pkg-b': { root: 'packages/react-components/pkg-b/library' },
      },
    };

    const standaloneA = await lintExecutor(
      { lintTargets: ['src'] },
      {
        root: tempWorkspace,
        cwd: tempWorkspace,
        isVerbose: false,
        projectName: 'pkg-a',
        nxJsonConfiguration: {},
        projectGraph: { nodes: {}, dependencies: {} },
        projectsConfigurations,
      },
    );
    const standaloneB = await lintExecutor(
      { lintTargets: ['src'] },
      {
        root: tempWorkspace,
        cwd: tempWorkspace,
        isVerbose: false,
        projectName: 'pkg-b',
        nxJsonConfiguration: {},
        projectGraph: { nodes: {}, dependencies: {} },
        projectsConfigurations,
      },
    );

    expect(standaloneA.success).toBe(true);
    expect(standaloneB.success).toBe(false);

    const taskGraph: TaskGraph = {
      roots: ['pkg-a:lint', 'pkg-b:lint'],
      dependencies: { 'pkg-a:lint': [], 'pkg-b:lint': [] },
      continuousDependencies: {},
      tasks: {
        'pkg-a:lint': {
          id: 'pkg-a:lint',
          target: { project: 'pkg-a', target: 'lint' },
          overrides: {},
          outputs: [],
          parallelism: true,
        },
        'pkg-b:lint': {
          id: 'pkg-b:lint',
          target: { project: 'pkg-b', target: 'lint' },
          overrides: {},
          outputs: [],
          parallelism: true,
        },
      },
    };

    const batchContext: ExecutorContext = {
      root: tempWorkspace,
      cwd: tempWorkspace,
      isVerbose: false,
      nxJsonConfiguration: {},
      projectGraph: { nodes: {}, dependencies: {} },
      projectsConfigurations,
    };

    const batchResults: Record<string, { success: boolean; terminalOutput: string }> = {};
    for await (const item of batchLint(
      taskGraph,
      { 'pkg-a:lint': { lintTargets: ['src'] }, 'pkg-b:lint': { lintTargets: ['src'] } },
      { maxBatchSize: 5, batchConcurrency: 1 },
      batchContext,
    )) {
      batchResults[item.task] = {
        success: item.result.success,
        terminalOutput: item.result.terminalOutput,
      };
    }

    expect(batchResults['pkg-a:lint'].success).toBe(standaloneA.success);
    expect(batchResults['pkg-a:lint'].terminalOutput).toBe('');

    expect(batchResults['pkg-b:lint'].success).toBe(standaloneB.success);
    expect(batchResults['pkg-b:lint'].terminalOutput).toContain('no-debugger');
    expect(batchResults['pkg-b:lint'].terminalOutput).not.toContain('no-console');
  });
});
