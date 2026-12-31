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

// 2. componentPath resolver for react-conformance under Bun (where require.main?.filename is undefined)
function resolveTestFilePathFromStack() {
  const stack = new Error().stack ?? '';
  for (const line of stack.split(/\r?\n/)) {
    // Handles JSC (`fn@/abs/Foo.test.tsx:10:3`, `at fn (/abs/Foo.test.tsx:10:3)`) and V8 stack lines.
    const match = line.match(
      /(?:\(|@|at\s+)(?:file:\/\/)?(\/[^\r\n()@]+?\.(?:test|spec)\.[jt]sx?)(?::\d+(?::\d+)?)?(?:\)|\s*$)/,
    );
    if (match) {
      let candidate = match[1];
      if (candidate.startsWith('file://')) {
        candidate = fileURLToPath(candidate);
      }
      return path.isAbsolute(candidate) ? candidate : path.resolve(process.cwd(), candidate);
    }
  }
  return undefined;
}

const COMPONENT_PATH_DIAG_KEY = Symbol.for('fluentui.forkBench.componentPathDiag');
if (!globalThis[COMPONENT_PATH_DIAG_KEY]) {
  globalThis[COMPONENT_PATH_DIAG_KEY] = { logged: false };
}

globalThis.__fluentBunResolveComponentPath = function resolveComponentPath(mainFilename) {
  let source = 'none';
  let testPath = mainFilename;
  if (testPath) {
    source = 'require.main';
  } else {
    const stateTestPath = globalThis.expect?.getState?.()?.testPath;
    if (stateTestPath) {
      testPath = stateTestPath;
      source = 'expect.getState().testPath';
    } else {
      const stackTestPath = resolveTestFilePathFromStack();
      if (stackTestPath) {
        testPath = stackTestPath;
        source = 'Error.stack';
      }
    }
  }

  if (!globalThis[COMPONENT_PATH_DIAG_KEY].logged) {
    globalThis[COMPONENT_PATH_DIAG_KEY].logged = true;
    console.log(`[bun-preload] componentPath resolved via ${source}: ${testPath ?? 'undefined'}`);
  }

  return typeof testPath === 'string' ? testPath.replace(/\.test(?=\.[jt]sx?$)/, '') : undefined;
};

// 3. @griffel/jest-serializer (strings) + Griffel DOM Element snapshot serializer.
// Bun's built-in DOMElement serializer does not invoke custom string serializers on attribute values,
// and @griffel/core stores lookup tables on `typeof window === 'undefined' ? global : window` via Symbol.for,
// so we read dynamically from window, globalThis, global, and the CJS @griffel/core module.
const griffelMod = rootRequire('@griffel/jest-serializer');
const griffelSerializer = griffelMod?.default ?? griffelMod;
let griffelCoreCjs = null;
try {
  griffelCoreCjs = rootRequire('@griffel/core');
} catch {
  griffelCoreCjs = null;
}

const SYM_DEBUG_RESET = Symbol.for('@griffel/DEBUG_RESET_CLASSES');
const SYM_DEF_LOOKUP = Symbol.for('@griffel/DEFINITION_LOOKUP_TABLE');

function collectGriffelTables(symbolKey, fallbackObj) {
  const tables = [];
  const seen = new Set();
  const add = obj => {
    if (obj && typeof obj === 'object' && !seen.has(obj)) {
      seen.add(obj);
      tables.push(obj);
    }
  };
  if (typeof window !== 'undefined') {
    add(window[symbolKey]);
  }
  add(globalThis[symbolKey]);
  if (typeof global !== 'undefined') {
    add(global[symbolKey]);
  }
  add(fallbackObj);
  return tables;
}

function lookupInTables(tables, token) {
  for (let i = 0; i < tables.length; i++) {
    const val = tables[i][token];
    if (val !== undefined) {
      return val;
    }
  }
  return undefined;
}

function hasGriffelClassesInClassAttr(classAttr) {
  if (typeof classAttr !== 'string' || classAttr.length === 0) {
    return false;
  }
  const debugTables = collectGriffelTables(SYM_DEBUG_RESET, griffelCoreCjs?.DEBUG_RESET_CLASSES);
  const defTables = collectGriffelTables(SYM_DEF_LOOKUP, griffelCoreCjs?.DEFINITION_LOOKUP_TABLE);
  const tokens = classAttr.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token && (lookupInTables(debugTables, token) || lookupInTables(defTables, token))) {
      return true;
    }
  }
  return false;
}

function stripGriffelClassesFromString(classAttr) {
  if (typeof classAttr !== 'string' || classAttr.length === 0) {
    return classAttr;
  }
  const debugTables = collectGriffelTables(SYM_DEBUG_RESET, griffelCoreCjs?.DEBUG_RESET_CLASSES);
  const defTables = collectGriffelTables(SYM_DEF_LOOKUP, griffelCoreCjs?.DEFINITION_LOOKUP_TABLE);
  const tokens = classAttr.split(/\s+/);
  const tokensToRemove = new Set();

  const addClassTokens = raw => {
    if (typeof raw !== 'string') {
      return;
    }
    for (const part of raw.split(/\s+/)) {
      if (part) {
        tokensToRemove.add(part);
      }
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    if (lookupInTables(debugTables, token)) {
      tokensToRemove.add(token);
      continue;
    }
    const entry = lookupInTables(defTables, token);
    if (entry) {
      tokensToRemove.add(token);
      const definitions = entry[0];
      if (definitions && typeof definitions === 'object') {
        for (const key of Object.keys(definitions)) {
          const classes = definitions[key];
          if (typeof classes === 'string') {
            addClassTokens(classes);
          } else if (Array.isArray(classes)) {
            addClassTokens(classes[0]);
            addClassTokens(classes[1]);
          }
        }
      }
    }
  }

  if (tokensToRemove.size === 0) {
    return classAttr;
  }

  return tokens
    .filter(t => t && !tokensToRemove.has(t))
    .join(' ')
    .trim();
}

const isDomElement = val =>
  val !== null &&
  typeof val === 'object' &&
  val.nodeType === 1 &&
  typeof val.getAttribute === 'function' &&
  typeof val.cloneNode === 'function';

const strippedElementClones = new WeakSet();

function elementSubtreeHasGriffelClass(el) {
  if (hasGriffelClassesInClassAttr(el.getAttribute('class'))) {
    return true;
  }
  if (typeof el.querySelectorAll === 'function') {
    const descendants = el.querySelectorAll('[class]');
    for (let i = 0; i < descendants.length; i++) {
      if (hasGriffelClassesInClassAttr(descendants[i].getAttribute('class'))) {
        return true;
      }
    }
  }
  return false;
}

function stripGriffelFromElementClone(el) {
  const clone = el.cloneNode(true);
  const stripOnNode = node => {
    strippedElementClones.add(node);
    const cls = node.getAttribute?.('class');
    if (typeof cls === 'string' && hasGriffelClassesInClassAttr(cls)) {
      node.setAttribute('class', stripGriffelClassesFromString(cls));
    }
  };

  stripOnNode(clone);
  if (typeof clone.querySelectorAll === 'function') {
    const descendants = clone.querySelectorAll('*');
    for (let i = 0; i < descendants.length; i++) {
      stripOnNode(descendants[i]);
    }
  }
  return clone;
}

const griffelDomElementSerializer = {
  test(val) {
    if (!isDomElement(val) || strippedElementClones.has(val)) {
      return false;
    }
    return elementSubtreeHasGriffelClass(val);
  },
  serialize(val, config, indentation, depth, refs, printer) {
    const clone = stripGriffelFromElementClone(val);
    if (typeof printer === 'function') {
      return printer(clone, config, indentation, depth, refs);
    }
    if (typeof config === 'function') {
      return config(clone);
    }
    return String(clone);
  },
  print(val, serialize) {
    const clone = stripGriffelFromElementClone(val);
    return serialize(clone);
  },
};

const griffelDynamicStringSerializer = {
  test(val) {
    return typeof val === 'string' && hasGriffelClassesInClassAttr(val);
  },
  print(val) {
    const stripped = stripGriffelClassesFromString(val);
    return `"${stripped.replace(/(?:class|className)="(.*)"/, (match, p1) => match.replace(p1, p1.trim()))}"`;
  },
};

const SERIALIZER_REGISTERED_EXPECTS_KEY = Symbol.for('fluentui.forkBench.registeredExpects');
if (!globalThis[SERIALIZER_REGISTERED_EXPECTS_KEY]) {
  globalThis[SERIALIZER_REGISTERED_EXPECTS_KEY] = new WeakSet();
}

function registerGriffelSerializers(expectObj) {
  if (!expectObj || typeof expectObj.addSnapshotSerializer !== 'function') {
    return;
  }
  const seen = globalThis[SERIALIZER_REGISTERED_EXPECTS_KEY];
  if (seen.has(expectObj)) {
    return;
  }
  seen.add(expectObj);
  if (griffelSerializer) {
    expectObj.addSnapshotSerializer(griffelSerializer);
  }
  expectObj.addSnapshotSerializer(griffelDynamicStringSerializer);
  expectObj.addSnapshotSerializer(griffelDomElementSerializer);
}

registerGriffelSerializers(globalThis.expect);
registerGriffelSerializers(bunTest.expect);

// 4. @oddbird/popover-polyfill (used by react-headless-components-preview)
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
