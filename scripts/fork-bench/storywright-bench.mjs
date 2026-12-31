// @ts-check
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const APP_ROOT = path.join(REPO_ROOT, 'apps/vr-tests-react-components');
const SOURCE_STORYBOOK_DIR = path.join(APP_ROOT, 'dist/storybook');
const WORK_DIR = path.join(APP_ROOT, 'dist/fork-bench-run');

const { mergeVrScreenshots } = require(path.join(REPO_ROOT, '.github/scripts/merge-vr-screenshots.js'));

const STORYWRIGHT_PKG_JSON = require.resolve('storywright/package.json', {
  paths: [REPO_ROOT, APP_ROOT],
});
const STORYWRIGHT_DIR = path.dirname(STORYWRIGHT_PKG_JSON);
const STORYWRIGHT_BIN = path.join(STORYWRIGHT_DIR, 'bin/storywright.js');
const PROCESSOR_JS_PATH = path.join(STORYWRIGHT_DIR, 'lib/StoryWrightProcessor/StoryWrightProcessor.js');
const EXECUTOR_JS_PATH = path.join(STORYWRIGHT_DIR, 'lib/StoryWrightProcessor/PlayWrightExecutor.js');

const COMMON_STORYWRIGHT_ARGS = [
  '--browsers',
  'chromium',
  '--waitTimeScreenshot',
  '500',
  '--concurrency',
  '4',
  '--headless',
  'true',
  '--bailOnStoriesError',
  '--stepsApi',
  'parameters',
];

/**
 * @typedef {{
 *   id: string;
 *   title?: string;
 *   kind?: string;
 *   name: string;
 *   importPath?: string;
 *   type?: string;
 *   tags?: string[];
 * }} StoryIndexEntry
 */

/**
 * Build a stratified 20-story subset: 10 from top E2223 offender components + 10 fast static stories.
 * Preserves original index.json ordering so batches naturally mix slow and fast stories.
 *
 * @param {string} sourceDir
 * @param {string} subsetDir
 */
function createStratifiedSubset(sourceDir, subsetDir) {
  const indexPath = path.join(sourceDir, 'index.json');
  if (!existsSync(indexPath)) {
    throw new Error(`Built Storybook index.json not found at ${indexPath}. Run build-storybook first.`);
  }

  const rawIndex = JSON.parse(readFileSync(indexPath, 'utf8'));
  const entriesKey = rawIndex.entries ? 'entries' : 'stories';
  /** @type {Record<string, StoryIndexEntry>} */
  const allEntriesObj = rawIndex[entriesKey] ?? {};
  const allEntries = Object.values(allEntriesObj).filter(entry => {
    if (entry.type && entry.type !== 'story') {
      return false;
    }
    if (Array.isArray(entry.tags) && entry.tags.includes('no-screenshot')) {
      return false;
    }
    return true;
  });

  /** @type {Set<string>} */
  const pickedIds = new Set();
  /** @type {Set<string>} */
  const pickedNameKeys = new Set();
  /** @type {Array<{ entry: StoryIndexEntry, group: 'offender' | 'fast', bucket: string }>} */
  const selectedMeta = [];

  /**
   * @param {string} bucket
   * @param {'offender' | 'fast'} group
   * @param {(entry: StoryIndexEntry) => boolean} predicate
   * @param {number} [count]
   */
  function pick(bucket, group, predicate, count = 1) {
    let picked = 0;
    for (const entry of allEntries) {
      if (picked >= count) {
        break;
      }
      if (pickedIds.has(entry.id)) {
        continue;
      }
      const title = entry.title ?? entry.kind ?? '';
      const nameKey = `${title}.${entry.name}`;
      if (pickedNameKeys.has(nameKey)) {
        continue;
      }
      if (predicate(entry)) {
        pickedIds.add(entry.id);
        pickedNameKeys.add(nameKey);
        selectedMeta.push({ entry, group, bucket });
        picked++;
      }
    }
  }

  const imp = (/** @type {StoryIndexEntry} */ e) => e.importPath ?? '';
  const ttl = (/** @type {StoryIndexEntry} */ e) => e.title ?? e.kind ?? '';

  // 10 stories from the top E2223 offender families (preferring interaction stories where available)
  pick('SpinButton (interactions)', 'offender', e => /SpinButtonInteractions\.stories/i.test(imp(e)), 1);
  pick('SpinButton', 'offender', e => /SpinButton/i.test(imp(e)) || /SpinButton/i.test(ttl(e)), 1);
  pick('Drawer', 'offender', e => /\/Drawer\//i.test(imp(e)) || /^Drawer\b/i.test(ttl(e)), 1);
  pick('Dialog', 'offender', e => /\/Dialog\//i.test(imp(e)) || /^Dialog\b/i.test(ttl(e)), 1);
  pick('Positioning', 'offender', e => /\/Positioning\//i.test(imp(e)) || /^Positioning/i.test(ttl(e)), 1);
  pick('Button', 'offender', e => /\/Button\/Button\.stories/i.test(imp(e)) || /^Button Converged$/i.test(ttl(e)), 1);
  pick('Table', 'offender', e => /\/Table\//i.test(imp(e)) || /^Table\b/i.test(ttl(e)), 1);
  pick('SplitButton', 'offender', e => /SplitButton\.stories/i.test(imp(e)) || /^SplitButton/i.test(ttl(e)), 1);
  pick('InteractionTag', 'offender', e => /InteractionTag/i.test(imp(e)) || /^InteractionTag/i.test(ttl(e)), 1);
  pick('Tree', 'offender', e => /Tree\.stories/i.test(imp(e)) || /^Tree$/i.test(ttl(e)), 1);

  // Fill any missing offender slots up to 10
  const offenderTarget = 10;
  if (selectedMeta.length < offenderTarget) {
    pick(
      'Offender fallback',
      'offender',
      e => /(SpinButton|Drawer|Dialog|Positioning|Button|Table|SplitButton|InteractionTag|Tree)/i.test(ttl(e)),
      offenderTarget - selectedMeta.length,
    );
  }

  // 10 fast static stories
  pick('Divider', 'fast', e => /\/Divider\//i.test(imp(e)) || /^Divider/i.test(ttl(e)), 1);
  pick('Badge', 'fast', e => /\/Badge\/Badge\.stories/i.test(imp(e)) || /^Badge Converged$/i.test(ttl(e)), 1);
  pick('Label', 'fast', e => /\/Label\.stories/i.test(imp(e)) || /^Label Converged$/i.test(ttl(e)), 1);
  pick('Text', 'fast', e => /\/Text\.stories/i.test(imp(e)) || /^Text Converged$/i.test(ttl(e)), 1);
  pick('Avatar', 'fast', e => /\/Avatar\.stories/i.test(imp(e)) || /^Avatar Converged$/i.test(ttl(e)), 1);
  pick('CounterBadge', 'fast', e => /CounterBadge/i.test(imp(e)) || /^CounterBadge/i.test(ttl(e)), 1);
  pick('Image', 'fast', e => /\/Image\//i.test(imp(e)) || /^Image Converged$/i.test(ttl(e)), 1);
  pick('Link', 'fast', e => /\/Link\//i.test(imp(e)) || /^Link Converged/i.test(ttl(e)), 1);
  pick('Card', 'fast', e => /\/Card\/Card\.stories/i.test(imp(e)) || /^Card Converged$/i.test(ttl(e)), 1);
  pick('Switch', 'fast', e => /\/Switch\.stories/i.test(imp(e)) || /^Switch Converged$/i.test(ttl(e)), 1);

  if (selectedMeta.length < 20) {
    pick('Fast fallback', 'fast', () => true, 20 - selectedMeta.length);
  }

  assert.equal(selectedMeta.length, 20, `Expected 20 stratified stories, selected ${selectedMeta.length}`);

  // Preserve original index.json key order
  /** @type {Record<string, StoryIndexEntry>} */
  const filteredEntries = {};
  for (const [id, entry] of Object.entries(allEntriesObj)) {
    if (pickedIds.has(id)) {
      filteredEntries[id] = entry;
    }
  }

  rmSync(subsetDir, { recursive: true, force: true });
  mkdirSync(subsetDir, { recursive: true });

  for (const entryName of readdirSync(sourceDir)) {
    if (entryName === 'index.json' || entryName === 'stories.json') {
      continue;
    }
    symlinkSync(path.join(sourceDir, entryName), path.join(subsetDir, entryName));
  }

  writeFileSync(
    path.join(subsetDir, 'index.json'),
    JSON.stringify({ ...rawIndex, [entriesKey]: filteredEntries }, null, 2),
  );

  const storiesJsonPath = path.join(sourceDir, 'stories.json');
  if (existsSync(storiesJsonPath)) {
    const rawStories = JSON.parse(readFileSync(storiesJsonPath, 'utf8'));
    /** @type {Record<string, unknown>} */
    const filteredStories = {};
    for (const [id, story] of Object.entries(rawStories.stories ?? {})) {
      if (pickedIds.has(id)) {
        filteredStories[id] = story;
      }
    }
    writeFileSync(
      path.join(subsetDir, 'stories.json'),
      JSON.stringify({ ...rawStories, stories: filteredStories }, null, 2),
    );
  }

  return {
    selectedMeta,
    orderedIds: Object.keys(filteredEntries),
  };
}

/**
 * Sample total RSS (in MB) of rootPid and all descendant processes using `ps`.
 *
 * @param {number} rootPid
 * @returns {number}
 */
function sampleProcessTreeRssMb(rootPid) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,rss='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    /** @type {Map<number, { ppid: number, rssKb: number }>} */
    const procs = new Map();
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const parts = trimmed.split(/\s+/);
      if (parts.length < 3) {
        continue;
      }
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const rssKb = Number(parts[2]);
      if (Number.isFinite(pid) && Number.isFinite(ppid) && Number.isFinite(rssKb)) {
        procs.set(pid, { ppid, rssKb });
      }
    }

    /** @type {Set<number>} */
    const tree = new Set([rootPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, info] of procs.entries()) {
        if (!tree.has(pid) && tree.has(info.ppid)) {
          tree.add(pid);
          grew = true;
        }
      }
    }

    let totalKb = 0;
    for (const pid of tree) {
      totalKb += procs.get(pid)?.rssKb ?? 0;
    }
    return totalKb / 1024;
  } catch {
    return 0;
  }
}

/**
 * Run Storywright CLI and measure wall-clock time, peak process-tree RSS, and E2223 count.
 *
 * @param {{
 *   label: string;
 *   urlDir: string;
 *   destDir: string;
 *   extraArgs?: string[];
 *   extraEnv?: Record<string, string>;
 * }} options
 */
function runStorywright(options) {
  const { label, urlDir, destDir, extraArgs = [], extraEnv = {} } = options;
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });

  const args = [STORYWRIGHT_BIN, '--url', urlDir, '--destpath', destDir, ...COMMON_STORYWRIGHT_ARGS, ...extraArgs];
  console.log(`\n▶ [${label}] node ${args.join(' ')}`);

  return new Promise((resolvePromise, rejectPromise) => {
    const startNs = process.hrtime.bigint();
    let stdout = '';
    let stderr = '';
    let peakRssMb = 0;

    const child = spawn(process.execPath, args, {
      cwd: APP_ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const sampler = setInterval(() => {
      if (child.pid) {
        const rss = sampleProcessTreeRssMb(child.pid);
        if (rss > peakRssMb) {
          peakRssMb = rss;
        }
      }
    }, 500);
    sampler.unref();

    child.stdout.on('data', chunk => {
      const text = chunk.toString();
      stdout += text;
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString();
      stderr += text;
    });

    child.on('error', err => {
      clearInterval(sampler);
      rejectPromise(err);
    });

    child.on('close', code => {
      clearInterval(sampler);
      const wallSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      const combined = `${stdout}\n${stderr}`;
      const e2223Matches = combined.match(/E2223\s*:/g) ?? [];
      const e2223Count = e2223Matches.length;

      console.log(
        `✅ [${label}] exit=${code} wall=${wallSec.toFixed(2)}s peakRSS=${peakRssMb.toFixed(1)}MB E2223=${e2223Count}`,
      );

      if (code !== 0) {
        console.error(`--- [${label}] stdout tail ---\n${stdout.slice(-4000)}`);
        console.error(`--- [${label}] stderr tail ---\n${stderr.slice(-4000)}`);
        rejectPromise(new Error(`[${label}] Storywright exited with code ${code}`));
        return;
      }

      resolvePromise({
        label,
        wallSec,
        peakRssMb,
        e2223Count,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * Hash every PNG in `dirPath` -> Map<filename, sha256>.
 *
 * @param {string} dirPath
 * @returns {Map<string, string>}
 */
function hashPngDirectory(dirPath) {
  /** @type {Map<string, string>} */
  const hashes = new Map();
  if (!existsSync(dirPath)) {
    return hashes;
  }
  const files = readdirSync(dirPath)
    .filter(name => name.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const buf = readFileSync(path.join(dirPath, file));
    const digest = createHash('sha256').update(buf).digest('hex');
    hashes.set(file, digest);
  }
  return hashes;
}

/**
 * Compare candidate PNG map against baseline PNG map.
 *
 * @param {Map<string, string>} baseline
 * @param {Map<string, string>} candidate
 */
function comparePngMaps(baseline, candidate) {
  const baselineFiles = Array.from(baseline.keys()).sort((a, b) => a.localeCompare(b));
  const candidateFiles = Array.from(candidate.keys()).sort((a, b) => a.localeCompare(b));

  const missingInCandidate = baselineFiles.filter(f => !candidate.has(f));
  const extraInCandidate = candidateFiles.filter(f => !baseline.has(f));
  /** @type {string[]} */
  const hashMismatches = [];

  for (const file of baselineFiles) {
    if (candidate.has(file) && baseline.get(file) !== candidate.get(file)) {
      hashMismatches.push(file);
    }
  }

  return {
    baselineCount: baselineFiles.length,
    candidateCount: candidateFiles.length,
    missingInCandidate,
    extraInCandidate,
    hashMismatches,
    exactFilenameMatch: missingInCandidate.length === 0 && extraInCandidate.length === 0,
    exactImageMatch: missingInCandidate.length === 0 && extraInCandidate.length === 0 && hashMismatches.length === 0,
  };
}

/**
 * Build patched StoryWrightProcessor.js replacing lockstep batches with a bounded worker queue.
 */
function buildPatchedProcessorSource() {
  return `"use strict";
exports.__esModule = true;
exports.StoryWrightProcessor = void 0;
const { join, resolve } = require("path");
const { readFileSync, existsSync } = require("fs");
const { BrowserUtils } = require("./BrowserUtils");
const { PlayWrightExecutor } = require("./PlayWrightExecutor");
const { partitionArray } = require("../utils");

class StoryWrightProcessor {
  static async process(options) {
    const startTime = Date.now();
    console.log("StoryWright processor (worker-queue patched) started @ ", new Date());

    const browsers = options.browsers;
    for (const browserName of browsers) {
      let browser;
      try {
        console.log("Starting browser test for " + browserName);
        browser = await BrowserUtils.getBrowserInstance(browserName, options.headless);
        const discoveryContext = await browser.newContext();
        const page = await discoveryContext.newPage();

        const STORY_URL = "https://stories/";
        await page.route(STORY_URL + "**", async (route, request) => {
          const url = request.url();
          const urlPath = url.slice(STORY_URL.length).split("?")[0].split("/");
          const filePath = join(options.url, ...urlPath);
          if (existsSync(filePath)) {
            route.fulfill({ path: filePath });
          } else {
            console.log("Local file not found -> Abort request for " + url);
            route.abort();
          }
        });

        await page.goto(join(STORY_URL, "iframe.html"));

        let stories;
        try {
          const scriptKind = {
            component: join(__dirname, "GetStories.js"),
            parameters: join(__dirname, "GetStoriesV2.js"),
          };
          const getStoriesScriptPath = scriptKind[options.stepsApi];
          const getStoriesScript = readFileSync(getStoriesScriptPath, "utf8");
          if (options.stepsApi === "parameters") {
            await page.waitForFunction(() => window["__STORYBOOK_PREVIEW__"]);
          }
          const { storiesWithSteps, errors } = await page.evaluate(getStoriesScript);
          stories = storiesWithSteps;

          if (errors.length) {
            console.warn("-".repeat(60));
            console.warn("🚨 [" + errors.length + "] errors occurred while processing Stories to obtain Steps definitions:\\n");
            console.warn(errors.join("\\n"));
            console.warn("-".repeat(60), "\\n");
            if (options.bailOnStoriesError) {
              process.exit(1);
            }
          }
        } catch (err) {
          const storiesJsonPath = resolve(options.url, "stories.json");
          if (!existsSync(storiesJsonPath)) {
            console.log("stories.json not found at ", storiesJsonPath);
            throw err;
          }
          const rawStoriesObject = require(storiesJsonPath);
          stories = Object.values(rawStoriesObject.stories ?? {});
          console.log(stories.length + " stories found");
          console.warn("NOTE: stories Steps will not be processed");
        }

        if (options.totalPartitions > 1) {
          console.log(
            "Starting partitioning with ",
            "Total partitions -",
            options.totalPartitions,
            "&",
            "Partition index to select -",
            options.partitionIndex,
            "&",
            "Total Stories length -",
            stories.length
          );
          stories = partitionArray(stories, options.partitionIndex, options.totalPartitions);
        }

        await page.close();
        await discoveryContext.close();
        console.log(stories.length + " stories found");

        let storyIndex = 0;
        let nextCursor = 0;
        const workerCount = Math.min(Math.max(1, Number(options.concurrency) || 1), stories.length);

        const processOneStory = async (story) => {
          const id = story["id"];
          const tags = story["tags"];
          if (tags && tags.includes("no-screenshot")) {
            console.log("StoryId: " + id + " has tag no-screenshot hence skipping.");
            return;
          }

          const ssNamePrefix = (story["kind"] + "." + story["name"])
            .replaceAll("/", "-")
            .replaceAll("\\\\", "-");

          for (const excludePattern of options.excludePatterns) {
            const regex = new RegExp(excludePattern);
            if (regex.test(ssNamePrefix)) {
              console.log("Skipping story " + ssNamePrefix + " as it matches exclude pattern " + excludePattern);
              return;
            }
          }

          let context;
          try {
            context = await browser.newContext();
            const storyPage = await context.newPage();
            await storyPage.route(STORY_URL + "**", async (route, request) => {
              const url = request.url();
              const urlPath = url.slice(STORY_URL.length).split("?")[0].split("/");
              const filePath = join(options.url, ...urlPath);
              if (existsSync(filePath)) {
                route.fulfill({ path: filePath });
              } else {
                console.log("Local file not found -> Abort request for " + url);
                route.abort();
              }
            });

            await storyPage.setViewportSize({ width: 1920, height: 964 });

            await storyPage.addInitScript(() => {
              document.addEventListener("DOMContentLoaded", () => {
                const style = document.createElement("style");
                style.textContent = \`
                      /* Hide caret */
                      * { caret-color: transparent !important; }
                      /* Instant transitions and animations */
                      * > * { transition-duration: 0ms !important; animation-duration: 0ms !important; }
                    \`;
                document.head.appendChild(style);
              });
            });

            if (!options.skipSteps) {
              const playWrightExecutor = new PlayWrightExecutor(
                storyPage,
                ssNamePrefix,
                browserName,
                options,
                story
              );
              await playWrightExecutor.exposeFunctions();
              await storyPage.goto(join(STORY_URL, "iframe.html?id=" + id));
              await playWrightExecutor.processStory();
              console.log("story:" + ++storyIndex + "/" + stories.length + "  " + id);
            }
          } catch (err) {
            console.log("**ERROR** for story " + ssNamePrefix + " " + story["id"] + " " + storyIndex + "/" + stories.length + " " + err);
            if (options.bailOnStoriesError) {
              process.exit(1);
            }
          } finally {
            if (context != null) {
              await context.close();
            }
          }
        };

        const runWorker = async () => {
          while (true) {
            const idx = nextCursor++;
            if (idx >= stories.length) {
              return;
            }
            await processOneStory(stories[idx]);
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker())).catch((reason) => {
          console.log("**ERROR** " + reason);
        });
      } catch (err) {
        console.log("** ERROR ** " + err);
      } finally {
        console.log("Closing process !!");
        if (browser != null && browser.isConnected()) {
          await browser.close();
        }
        const endTime = Date.now();
        console.log("StoryWright took ", Math.round((endTime - startTime) / 1000), "secs to complete.");
        console.log("StoryWright processor completed @ ", new Date());
      }
    }
  }
}

exports.StoryWrightProcessor = StoryWrightProcessor;
`;
}

/**
 * Build prototype override appended to PlayWrightExecutor.js for E2223 timer telemetry.
 */
function buildExecutorTelemetryPatch() {
  return `
/* === FORK BENCHMARK PATCH: E2223 setTimeout telemetry === */
(function () {
  const telemetryFile = process.env.STORYWRIGHT_TELEMETRY_FILE;

  PlayWrightExecutor.prototype.getIsPageBusyMethod = async function () {
    const busy = new Busy(0, new Map(), 0);
    busy.pendingTimeoutMeta = new Map();

    this.page.on("request", (request) => {
      const url = request.url();
      const networkCount = busy.pendingNetworkMap.get(url);
      if (!networkCount || networkCount === 0) {
        busy.pendingNetworkMap.set(url, 1);
      } else {
        busy.pendingNetworkMap.set(url, networkCount + 1);
      }
    });

    this.page.on("response", (response) => {
      const url = response.url();
      const networkCount = busy.pendingNetworkMap.get(url);
      if (networkCount <= 1) {
        busy.pendingNetworkMap.delete(url);
      } else {
        busy.pendingNetworkMap.set(url, networkCount - 1);
      }
    });

    const timeoutIdSet = new Set();

    await this.page.exposeFunction("__pwBusy__", (key, timeoutId, delayMs, stack) => {
      if (key === "timeouts++") {
        timeoutIdSet.add(timeoutId);
        busy.pendingTimeouts++;
        busy.pendingTimeoutMeta.set(timeoutId, {
          delay: Number.isFinite(Number(delayMs)) ? Number(delayMs) : 0,
          stack: typeof stack === "string" ? stack : "",
          createdAt: Date.now(),
        });
      } else if (key === "timeouts--") {
        if (timeoutIdSet.has(timeoutId)) {
          timeoutIdSet.delete(timeoutId);
          busy.pendingTimeouts--;
        }
        busy.pendingTimeoutMeta.delete(timeoutId);
      } else if (key === "dom++") {
        busy.pendingDom++;
      } else if (key === "dom--") {
        busy.pendingDom--;
      }
    });

    await this.page.addInitScript(\`{
      const _setTimeout = window.setTimeout;
      const _clearTimeout = window.clearTimeout;

      window.clearTimeout = (timeoutId) => {
        _clearTimeout(timeoutId);
        window.__pwBusy__("timeouts--", timeoutId);
      };

      window.setTimeout = function (fn, delay, params) {
        const isInNearFuture = delay < 1000 * 7;
        var timeoutId = _setTimeout(function () {
          try {
            fn && fn(params);
          } finally {
            window.__pwBusy__("timeouts--", timeoutId);
          }
        }, delay);
        if (isInNearFuture) {
          var stack = "";
          try {
            stack = (new Error().stack || "")
              .split("\\\\n")
              .slice(1, 8)
              .map(function (line) { return line.trim(); })
              .join(" | ");
          } catch (e) {}
          window.__pwBusy__("timeouts++", timeoutId, Number(delay), stack);
        }
        return timeoutId;
      };

      new MutationObserver(() => {
        window.__pwBusy__("dom++");
        requestAnimationFrame(() => { window.__pwBusy__("dom--"); });
      }).observe(document, { attributes: true, childList: true, subtree: true });
    }\`);

    return async () => {
      await this.page.waitForLoadState("load");
      await this.page.waitForLoadState("networkidle");
      if (busy.pendingTimeouts < 0) {
        console.log("ERRR : Pending timeouts less than 0 " + busy.pendingTimeouts);
      }
      return busy;
    };
  };

  PlayWrightExecutor.prototype.checkIfPageIsBusy = async function (screenshotPath) {
    const timeout = Date.now() + 5000;
    let isBusy;
    let busy;
    do {
      await this.delay(this.options.waitTimeScreenshot);
      busy = await this.isPageBusy();
      isBusy = busy.pendingTimeouts + busy.pendingNetworkMap.size + busy.pendingDom > 0;
    } while (isBusy && Date.now() < timeout);

    if (isBusy) {
      let reason = "unknown";
      if (busy.pendingTimeouts > 0) {
        reason = "timeouts";
        console.log("E2223 : Page busy. Pending timeouts for " + this.page.url() + " Path = " + screenshotPath);
      } else if (busy.pendingNetworkMap.size > 0) {
        reason = "network";
        console.log(
          "E2223 : Page busy. Pending network for " +
            this.page.url() +
            " Path = " +
            screenshotPath +
            " PendingUrls = " +
            JSON.stringify(Array.from(busy.pendingNetworkMap))
        );
      } else if (busy.pendingDom > 0) {
        reason = "dom";
        console.log("E2223 : Page busy. Pending dom for " + this.page.url() + " Path = " + screenshotPath);
      } else {
        console.log("E2223 : Page busy for " + this.page.url() + " Path = " + screenshotPath);
      }

      if (telemetryFile) {
        const now = Date.now();
        const timers = busy.pendingTimeoutMeta
          ? Array.from(busy.pendingTimeoutMeta.values()).map((meta) => ({
              delay: meta.delay,
              ageMs: now - meta.createdAt,
              stack: meta.stack,
            }))
          : [];
        const record = {
          reason,
          storyId: this.story && this.story.id ? this.story.id : "unknown",
          url: this.page.url(),
          screenshot: path_1.basename(screenshotPath),
          pendingTimeouts: busy.pendingTimeouts,
          pendingNetworkCount: busy.pendingNetworkMap.size,
          pendingDom: busy.pendingDom,
          timers,
        };
        try {
          fs.appendFileSync(telemetryFile, JSON.stringify(record) + "\\n");
        } catch (err) {
          console.warn("Failed writing E2223 telemetry:", err && err.message);
        }
      }
    }
  };
})();
`;
}

/**
 * Normalize a browser timer stack trace into a compact grouping key.
 *
 * @param {string} rawStack
 */
function normalizeStackOrigin(rawStack) {
  if (!rawStack) {
    return '<no stack>';
  }
  const frames = rawStack
    .split(' | ')
    .map(f => f.trim())
    .filter(f => f && !/^at window\.setTimeout\b/.test(f))
    .slice(0, 3)
    .map(frame =>
      frame
        .replace(/https?:\/\/stories\//g, '')
        .replace(/\.[0-9a-f]{8,}\.iframe\.bundle\.js/gi, '.iframe.bundle.js')
        .replace(/\?[^):]+/g, ''),
    );
  return frames.length > 0 ? frames.join(' <- ') : '<wrapper only>';
}

/**
 * Summarize E2223 NDJSON telemetry into delay histogram + top stack-trace origins.
 *
 * @param {string} telemetryPath
 */
function analyzeTelemetry(telemetryPath) {
  const buckets = {
    '<100ms': 0,
    '100-500ms': 0,
    '500-2000ms': 0,
    '2000-5000ms': 0,
    '5000-7000ms': 0,
    other: 0,
  };
  const reasons = { timeouts: 0, network: 0, dom: 0, unknown: 0 };
  /** @type {Map<string, { count: number, stories: Set<string>, delays: number[] }>} */
  const origins = new Map();
  let totalEvents = 0;
  let totalPendingTimers = 0;

  if (!existsSync(telemetryPath)) {
    return { totalEvents, totalPendingTimers, reasons, buckets, topOrigins: [] };
  }

  const lines = readFileSync(telemetryPath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const rec = JSON.parse(line);
    totalEvents++;
    const reasonKey = rec.reason in reasons ? rec.reason : 'unknown';
    reasons[reasonKey]++;

    for (const timer of rec.timers ?? []) {
      totalPendingTimers++;
      const d = Number(timer.delay);
      if (d < 100) {
        buckets['<100ms']++;
      } else if (d < 500) {
        buckets['100-500ms']++;
      } else if (d < 2000) {
        buckets['500-2000ms']++;
      } else if (d < 5000) {
        buckets['2000-5000ms']++;
      } else if (d < 7000) {
        buckets['5000-7000ms']++;
      } else {
        buckets.other++;
      }

      const origin = normalizeStackOrigin(timer.stack);
      let stat = origins.get(origin);
      if (!stat) {
        stat = { count: 0, stories: new Set(), delays: [] };
        origins.set(origin, stat);
      }
      stat.count++;
      stat.stories.add(rec.storyId);
      stat.delays.push(d);
    }
  }

  const topOrigins = Array.from(origins.entries())
    .map(([origin, stat]) => {
      const sortedDelays = [...stat.delays].sort((a, b) => a - b);
      const minDelay = sortedDelays[0] ?? 0;
      const maxDelay = sortedDelays[sortedDelays.length - 1] ?? 0;
      const medianDelay = sortedDelays[Math.floor(sortedDelays.length / 2)] ?? 0;
      return {
        origin,
        count: stat.count,
        stories: Array.from(stat.stories).sort(),
        minDelay,
        medianDelay,
        maxDelay,
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  return { totalEvents, totalPendingTimers, reasons, buckets, topOrigins };
}

async function main() {
  rmSync(WORK_DIR, { recursive: true, force: true });
  mkdirSync(WORK_DIR, { recursive: true });

  const subsetDir = path.join(WORK_DIR, 'storybook-subset');
  const { selectedMeta, orderedIds } = createStratifiedSubset(SOURCE_STORYBOOK_DIR, subsetDir);

  console.log(`Selected ${orderedIds.length} stratified stories (preserving index.json order):`);
  for (const [idx, id] of orderedIds.entries()) {
    const meta = selectedMeta.find(m => m.entry.id === id);
    console.log(`  ${String(idx + 1).padStart(2, ' ')}. [${meta?.group}/${meta?.bucket}] ${id}`);
  }

  // Pass 1: Baseline (unpatched Storywright)
  const pass1Dir = path.join(WORK_DIR, 'pass1-baseline');
  const pass1Run = await runStorywright({
    label: 'Pass 1: Baseline (unpatched)',
    urlDir: subsetDir,
    destDir: pass1Dir,
  });
  const baselineHashes = hashPngDirectory(pass1Dir);
  assert.ok(baselineHashes.size > 0, 'Baseline produced 0 PNG screenshots');

  // Pass 2: 2-way partitioned run (--totalPartitions 2) + merge-vr-screenshots.js
  const pass2ShardsDir = path.join(WORK_DIR, 'pass2-shards');
  const shard0Root = path.join(pass2ShardsDir, 'vrscreenshot-shard-0');
  const shard1Root = path.join(pass2ShardsDir, 'vrscreenshot-shard-1');
  const shard0ProjDir = path.join(shard0Root, 'vr-tests-react-components');
  const shard1ProjDir = path.join(shard1Root, 'vr-tests-react-components');

  const pass2Shard0 = await runStorywright({
    label: 'Pass 2a: Partition 1/2 (shard 0)',
    urlDir: subsetDir,
    destDir: shard0ProjDir,
    extraArgs: ['--totalPartitions', '2', '--partitionIndex', '1'],
  });
  const shard0Files = Array.from(hashPngDirectory(shard0ProjDir).keys());
  writeFileSync(
    path.join(shard0Root, 'shard-manifest.json'),
    JSON.stringify(
      {
        shard: 0,
        projects: {
          'vr-tests-react-components': { count: shard0Files.length, files: shard0Files },
        },
      },
      null,
      2,
    ),
  );

  const pass2Shard1 = await runStorywright({
    label: 'Pass 2b: Partition 2/2 (shard 1)',
    urlDir: subsetDir,
    destDir: shard1ProjDir,
    extraArgs: ['--totalPartitions', '2', '--partitionIndex', '2'],
  });
  const shard1Files = Array.from(hashPngDirectory(shard1ProjDir).keys());
  writeFileSync(
    path.join(shard1Root, 'shard-manifest.json'),
    JSON.stringify(
      {
        shard: 1,
        projects: {
          'vr-tests-react-components': { count: shard1Files.length, files: shard1Files },
        },
      },
      null,
      2,
    ),
  );

  const pass2MergedDir = path.join(WORK_DIR, 'pass2-merged');
  const mergeResult = mergeVrScreenshots({
    shardsDir: pass2ShardsDir,
    outputDir: pass2MergedDir,
    expectedShards: 2,
  });
  assert.equal(mergeResult.collisions.length, 0, 'Pass 2 merge detected filename collisions');

  const pass2Hashes = hashPngDirectory(path.join(pass2MergedDir, 'vr-tests-react-components'));
  const pass2Diff = comparePngMaps(baselineHashes, pass2Hashes);
  assert.equal(
    pass2Diff.candidateCount,
    pass2Diff.baselineCount,
    `Pass 2 PNG count mismatch: expected ${pass2Diff.baselineCount}, got ${pass2Diff.candidateCount}`,
  );
  assert.ok(
    pass2Diff.exactFilenameMatch,
    `Pass 2 filename mismatch: missing=${JSON.stringify(pass2Diff.missingInCandidate)} extra=${JSON.stringify(pass2Diff.extraInCandidate)}`,
  );

  // Pass 3: Patched Storywright (bounded concurrency-4 worker queue + E2223 timer telemetry)
  const pass3Dir = path.join(WORK_DIR, 'pass3-patched');
  const telemetryPath = path.join(WORK_DIR, 'e2223-telemetry.ndjson');
  rmSync(telemetryPath, { force: true });

  const origProcessorSrc = readFileSync(PROCESSOR_JS_PATH, 'utf8');
  const origExecutorSrc = readFileSync(EXECUTOR_JS_PATH, 'utf8');

  let pass3Run;
  try {
    writeFileSync(PROCESSOR_JS_PATH, buildPatchedProcessorSource(), 'utf8');
    writeFileSync(EXECUTOR_JS_PATH, origExecutorSrc + '\n' + buildExecutorTelemetryPatch(), 'utf8');

    pass3Run = await runStorywright({
      label: 'Pass 3: Patched (worker queue + E2223 telemetry)',
      urlDir: subsetDir,
      destDir: pass3Dir,
      extraEnv: {
        STORYWRIGHT_TELEMETRY_FILE: telemetryPath,
      },
    });
  } finally {
    writeFileSync(PROCESSOR_JS_PATH, origProcessorSrc, 'utf8');
    writeFileSync(EXECUTOR_JS_PATH, origExecutorSrc, 'utf8');
  }

  const pass3Hashes = hashPngDirectory(pass3Dir);
  const pass3Diff = comparePngMaps(baselineHashes, pass3Hashes);
  const telemetry = analyzeTelemetry(telemetryPath);

  const pass2MaxShardSec = Math.max(pass2Shard0.wallSec, pass2Shard1.wallSec);
  const pass2SumSec = pass2Shard0.wallSec + pass2Shard1.wallSec;
  const pass2PeakRssMb = Math.max(pass2Shard0.peakRssMb, pass2Shard1.peakRssMb);
  const pass2E2223 = pass2Shard0.e2223Count + pass2Shard1.e2223Count;
  const pass3Speedup = pass1Run.wallSec / Math.max(pass3Run.wallSec, 0.001);
  const pass2ProjectedSpeedup = pass1Run.wallSec / Math.max(pass2MaxShardSec, 0.001);

  const summaryLines = [
    '## Fork VRT Benchmark: Storywright Worker Queue, 2-Way Partition Parity & E2223 Telemetry',
    '',
    `Stratified subset: **${orderedIds.length} stories** (10 E2223 offender families + 10 fast static stories, original \`index.json\` order).`,
    '',
    '### Pass Comparison',
    '',
    '| Pass | Wall Time (s) | Speedup vs Baseline | Peak Tree RSS (MB) | E2223 Count | PNG Count | Filename Match | Exact SHA-256 Image Match |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
    `| 1. Baseline (unpatched) | ${pass1Run.wallSec.toFixed(2)} | 1.00x | ${pass1Run.peakRssMb.toFixed(1)} | ${pass1Run.e2223Count} | ${baselineHashes.size} | baseline | baseline |`,
    `| 2. 2-way Partition + Merge | shard0=${pass2Shard0.wallSec.toFixed(2)} / shard1=${pass2Shard1.wallSec.toFixed(2)} (max=${pass2MaxShardSec.toFixed(2)}, sum=${pass2SumSec.toFixed(2)}) | ${pass2ProjectedSpeedup.toFixed(2)}x (2-runner) | ${pass2PeakRssMb.toFixed(1)} | ${pass2E2223} | ${pass2Hashes.size} (${shard0Files.length}+${shard1Files.length}, 0 collisions) | ${pass2Diff.exactFilenameMatch ? 'PASS' : 'FAIL'} | ${pass2Diff.exactImageMatch ? '100% PASS' : `${pass2Hashes.size - pass2Diff.hashMismatches.length}/${pass2Hashes.size} (${pass2Diff.hashMismatches.length} diff)`} |`,
    `| 3. Patched (worker queue + telemetry) | ${pass3Run.wallSec.toFixed(2)} | ${pass3Speedup.toFixed(2)}x | ${pass3Run.peakRssMb.toFixed(1)} | ${pass3Run.e2223Count} | ${pass3Hashes.size} | ${pass3Diff.exactFilenameMatch ? 'PASS' : 'FAIL'} | ${pass3Diff.exactImageMatch ? '100% PASS' : `${pass3Hashes.size - pass3Diff.hashMismatches.length}/${pass3Hashes.size} (${pass3Diff.hashMismatches.length} diff)`} |`,
    '',
    '### E2223 Pending `setTimeout` Delay Histogram (Pass 3)',
    '',
    `- Total \`E2223\` events recorded: **${telemetry.totalEvents}** (timeouts=${telemetry.reasons.timeouts}, network=${telemetry.reasons.network}, dom=${telemetry.reasons.dom}, unknown=${telemetry.reasons.unknown})`,
    `- Total pending timers snapshotted at \`E2223\`: **${telemetry.totalPendingTimers}**`,
    '',
    '| Delay Bucket | Pending Timers at E2223 |',
    '| --- | ---: |',
    `| \`<100ms\` | ${telemetry.buckets['<100ms']} |`,
    `| \`100-500ms\` | ${telemetry.buckets['100-500ms']} |`,
    `| \`500-2000ms\` | ${telemetry.buckets['500-2000ms']} |`,
    `| \`2000-5000ms\` | ${telemetry.buckets['2000-5000ms']} |`,
    `| \`5000-7000ms\` | ${telemetry.buckets['5000-7000ms']} |`,
    '',
    '### Top `E2223` Pending Timer Stack Origins (Pass 3)',
    '',
  ];

  if (telemetry.topOrigins.length > 0) {
    summaryLines.push(
      '| Count | Delay min / median / max (ms) | Stories | Stack Origin |',
      '| ---: | --- | --- | --- |',
    );
    for (const item of telemetry.topOrigins) {
      const storiesPreview =
        item.stories.length <= 3
          ? item.stories.join(', ')
          : `${item.stories.slice(0, 3).join(', ')} (+${item.stories.length - 3})`;
      const safeOrigin = item.origin.replace(/\|/g, '\\|');
      summaryLines.push(
        `| ${item.count} | ${item.minDelay} / ${item.medianDelay} / ${item.maxDelay} | ${storiesPreview} | \`${safeOrigin}\` |`,
      );
    }
  } else {
    summaryLines.push('_No pending timers observed during E2223 events in Pass 3._');
  }

  summaryLines.push('', '### Selected Stratified Stories', '');
  for (const [idx, id] of orderedIds.entries()) {
    const meta = selectedMeta.find(m => m.entry.id === id);
    summaryLines.push(`${idx + 1}. \`${id}\` (${meta?.group}: ${meta?.bucket})`);
  }
  summaryLines.push('');

  const summaryMarkdown = summaryLines.join('\n');
  console.log('\n' + summaryMarkdown);

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown);
  }

  // Final strict assertions for Pass 3 parity against Baseline
  assert.equal(
    pass3Diff.candidateCount,
    pass3Diff.baselineCount,
    `Pass 3 PNG count mismatch: expected ${pass3Diff.baselineCount}, got ${pass3Diff.candidateCount}`,
  );
  assert.ok(
    pass3Diff.exactFilenameMatch,
    `Pass 3 filename mismatch: missing=${JSON.stringify(pass3Diff.missingInCandidate)} extra=${JSON.stringify(pass3Diff.extraInCandidate)}`,
  );
  assert.equal(
    pass3Diff.hashMismatches.length,
    0,
    `Pass 3 PNG SHA-256 mismatch on ${pass3Diff.hashMismatches.length} file(s): ${pass3Diff.hashMismatches.join(', ')}`,
  );
}

main().catch(err => {
  console.error('❌ Benchmark failed:', err);
  process.exit(1);
});
