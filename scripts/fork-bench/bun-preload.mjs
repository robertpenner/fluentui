import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bunTest from 'bun:test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
const headlessRequire = createRequire(
  path.join(REPO_ROOT, 'packages/react-components/react-headless-components-preview/library/package.json'),
);

// Ensure bun:test globals exist before loading Jest-oriented setup packages.
if (typeof globalThis.expect === 'undefined') {
  globalThis.expect = bunTest.expect;
}
if (typeof globalThis.afterEach === 'undefined') {
  globalThis.afterEach = bunTest.afterEach;
}
if (typeof globalThis.beforeEach === 'undefined') {
  globalThis.beforeEach = bunTest.beforeEach;
}
if (typeof globalThis.beforeAll === 'undefined') {
  globalThis.beforeAll = bunTest.beforeAll;
}
if (typeof globalThis.afterAll === 'undefined') {
  globalThis.afterAll = bunTest.afterAll;
}
if (typeof globalThis.describe === 'undefined') {
  globalThis.describe = bunTest.describe;
}
if (typeof globalThis.it === 'undefined') {
  globalThis.it = bunTest.it;
}
if (typeof globalThis.test === 'undefined') {
  globalThis.test = bunTest.test;
}
if (typeof globalThis.jest === 'undefined' && bunTest.jest) {
  globalThis.jest = bunTest.jest;
}

// Mirror jest.preset.js reactDepsPaths so React 18 / RTL 16 are resolved consistently
// (e.g., `@testing-library/react-hooks` -> `@testing-library/react`, and avoiding React 17 via a11y-testing).
const PLUGIN_GUARD = Symbol.for('fluentui.forkBench.bunReactDepsPlugin');
if (typeof Bun !== 'undefined' && typeof Bun.plugin === 'function' && !globalThis[PLUGIN_GUARD]) {
  globalThis[PLUGIN_GUARD] = true;
  const reactDepsMap = new Map([
    ['@testing-library/react-hooks', rootRequire.resolve('@testing-library/react')],
    ['@testing-library/react', rootRequire.resolve('@testing-library/react')],
    ['@testing-library/dom', rootRequire.resolve('@testing-library/dom')],
    ['react', rootRequire.resolve('react')],
    ['react/jsx-runtime', rootRequire.resolve('react/jsx-runtime')],
    ['react-dom', rootRequire.resolve('react-dom')],
    ['react-dom/client', rootRequire.resolve('react-dom/client')],
    ['react-dom/server', rootRequire.resolve('react-dom/server')],
    ['react-dom/test-utils', rootRequire.resolve('react-dom/test-utils')],
    ['react-is', rootRequire.resolve('react-is')],
    ['react-test-renderer', rootRequire.resolve('react-test-renderer')],
  ]);

  Bun.plugin({
    name: 'fluentui-react-deps-paths',
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:@testing-library\/(?:react|dom|react-hooks)|react(?:\/jsx-runtime|-is|-dom(?:\/(?:client|server|test-utils))?|-test-renderer))$/,
        },
        args => {
          const target = reactDepsMap.get(args.path);
          return target ? { path: target } : undefined;
        },
      );
    },
  });
}

// 1. @testing-library/jest-dom matchers
rootRequire('@testing-library/jest-dom');

// 2. @griffel/jest-serializer snapshot serializer
const griffelMod = rootRequire('@griffel/jest-serializer');
const griffelSerializer = griffelMod?.default ?? griffelMod;
if (griffelSerializer && typeof globalThis.expect?.addSnapshotSerializer === 'function') {
  globalThis.expect.addSnapshotSerializer(griffelSerializer);
}

// 3. @oddbird/popover-polyfill (used by react-headless-components-preview)
try {
  headlessRequire('@oddbird/popover-polyfill');
} catch {
  rootRequire('@oddbird/popover-polyfill');
}

// 4. jsdom ResizeObserver + HTMLDialogElement shims (matching react-headless-components-preview/library/config/tests.cjs)
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {
      // no-op for jsdom
    }
    unobserve() {
      // no-op for jsdom
    }
    disconnect() {
      // no-op for jsdom
    }
  };
}

if (typeof HTMLDialogElement !== 'undefined') {
  const proto = HTMLDialogElement.prototype;

  if (!proto.showModal) {
    proto.showModal = function showModal() {
      this.setAttribute('open', '');
    };
  }

  if (!proto.show) {
    proto.show = function show() {
      this.setAttribute('open', '');
    };
  }

  if (!proto.close) {
    const pendingCloseEvents = new Set();
    globalThis.afterEach(() => {
      for (const timeout of pendingCloseEvents) {
        clearTimeout(timeout);
      }
      pendingCloseEvents.clear();
    });

    proto.close = function close() {
      if (!this.open) {
        return;
      }
      this.removeAttribute('open');
      const timeout = setTimeout(() => {
        pendingCloseEvents.delete(timeout);
        this.dispatchEvent(new Event('close'));
      }, 0);
      pendingCloseEvents.add(timeout);
    };
  }
}
