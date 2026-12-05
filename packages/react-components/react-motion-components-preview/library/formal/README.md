# `@fluentui/react-motion-components-preview` Formal Verification

This directory contains LemmaScript + Dafny proofs for three pure timing and scheduling kernels in `@fluentui/react-motion-components-preview`:

1. **`staggerCalculationsKernels`** (`src/choreography/Stagger/utils/stagger-calculations.ts`): legacy `@deprecated Stagger` total duration and per-item visibility calculations (`56` verified obligations, `6/6` defect mutations rejected).
2. **`choreographyTimingKernels`** (`src/choreography/choreography.ts`): POJO choreography atom timing (`delay`, `duration`, `iterations`, `endDelay`), sequence cursor advancement, empty-subtree transparency, negative-gap total extent, stagger ordering, and trailing hold spacer emission (`42` verified obligations, `6/6` defect mutations rejected).
3. **`choreographyFillKernels`** (`src/choreography/choreography.ts`): POJO choreography effective fill defaulting, chronological `(signedStart, ordinal)` ordering, backward-fill stripping, and mixed-property atom partitioning (`63` verified obligations, `5/5` defect mutations rejected).

No LemmaScript or Dafny packages are added to Fluent UI's `package.json` or `yarn.lock`. Verification runs via Penner's pinned toolchain (`lemmascript@0.6.18` and `dafny 4.11.0`).

## Running verification

From `/workspaces/penner`:

```bash
node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion-components-preview/library/formal/staggerCalculationsKernels.manifest.json \
  --mutations

node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion-components-preview/library/formal/choreographyTimingKernels.manifest.json \
  --mutations

node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion-components-preview/library/formal/choreographyFillKernels.manifest.json \
  --mutations
```

To run all Jest differential correspondence tests from `/workspaces/fluentui`:

```bash
yarn nx run react-motion-components-preview:test --testPathPatterns=formal/
```

---

## 1. `staggerCalculationsKernels`

To regenerate the Dafny model after editing `staggerCalculationsKernels.ts` (matching `regenScript` in the manifest, using Penner's pinned `lsc`):

```bash
cd /workspaces/fluentui/packages/react-components/react-motion-components-preview/library/formal && \
  node /workspaces/penner/apps/storybook/node_modules/lemmascript/tools/dist/lsc.js \
  regen --backend=dafny --time-limit=15 --extra-flags=--cores=2 staggerCalculationsKernels.ts
```

To run just the stagger Jest differential correspondence tests from `/workspaces/fluentui`:

```bash
yarn nx run react-motion-components-preview:test --testPathPatterns=staggerCalculationsKernels.test.ts
```

## Proof boundary and subset rationale

`src/choreography/Stagger/utils/stagger-calculations.ts` imports `StaggerProps` and `motionTokens`, uses `Pick<...>` with destructured default parameters (`Option<number>`), and builds its output array with `Array.from`. Those constructs sit outside LemmaScript 0.6.18's TypeScript fragment.

`staggerCalculationsKernels.ts` models the exact arithmetic and indexing of `getStaggerTotalDuration` and `staggerItemsVisibilityAtTime` using exact mathematical `real` values for `elapsed`, `itemDelay`, `itemDuration`, and `totalDuration` (so proofs cover both integer and fractional `DOMHighResTimeStamp` millisecond inputs) and `int` for `itemCount`, `completedSteps`, and array indices. `staggerCalculationsKernels.test.ts` checks exact equality between the verified kernels and the production exports across negative, zero, single, fractional, and multi-item inputs.

## Proven laws (exact-real arithmetic, integer `itemCount`)

All 56 obligations verify with zero `assume`, `havoc`, `import`, or `{:axiom}` escapes (using import-free real product and floor-division monotonicity lemmas), and every law with preconditions has a parameterless non-vacuity witness lemma. All theorems below hold over exact mathematical `real` timing values and `int` item counts; see "Outside the proof boundary" for concrete JavaScript IEEE-754 binary64 and fractional-`itemCount` divergences.

- **`getStaggerTotalDurationKernel`:**
  - `TotalDurationNonNegative`: result is always `>= 0`.
  - `TotalDurationEmpty`: `itemCount <= 0 ==> result == 0`.
  - `TotalDurationSingleItem`: `itemCount == 1 ==> result == max(0, itemDuration)`.
  - `TotalDurationExactFormula`: `itemCount >= 1 ==> result == max(0, itemDelay * (itemCount - 1) + itemDuration)`.
  - `TotalDurationMonotonicInItemCount`: non-decreasing in `itemCount` when `itemDelay >= 0`.
  - `TotalDurationMonotonicInItemDelay`: non-decreasing in `itemDelay` when `itemCount >= 1`.
  - `TotalDurationMonotonicInItemDuration`: non-decreasing in `itemDuration`.
- **`staggerItemsVisibilityAtTimeKernel`:**
  - `VisibilityLengthInvariant`: `itemsVisibility.length === max(0, itemCount)`.
  - `ImmediateCompletionWhenDelayNonPositive`: when `itemCount > 0` and `itemDelay <= 0`, all items reach their final state immediately (`true` for enter, `false` for exit).
  - `BoundaryAtElapsedZero`: when `itemCount > 0`, `itemDelay > 0`, and `elapsed === 0`, enter shows only index `0` (forward) or `itemCount - 1` (reversed), while exit keeps every item visible (`true`).
  - `PerIndexVisibilityFormula`: for `itemCount > 0`, `itemDelay > 0`, and `elapsed > 0`, `totalDuration == getStaggerTotalDurationKernel(itemCount, itemDelay, itemDuration)`, and every index `i` is in its completed state iff `i <= floor(elapsed / itemDelay)` (forward) or `itemCount - 1 - i <= floor(elapsed / itemDelay)` (reversed).
  - `MonotonicProgressionInElapsed`: for `itemCount > 0`, `itemDelay > 0`, and `0 <= t1 <= t2`, visibility is pointwise monotonic and `CountVisible` is non-decreasing for enter and non-increasing for exit.
  - `EnterExitComplementAfterZero`: whenever `itemDelay <= 0` or `elapsed !== 0`, exit visibility is the exact bitwise complement of enter visibility.
  - `ReversedSymmetry`: `reversed: true` mirrors `reversed: false` (`vis_rev[i] === vis[itemCount - 1 - i]`) and is an involution.
  - `CompletionAtTotalDuration`: in exact-real arithmetic, for `itemCount > 0`, `itemDelay > 0`, `itemDuration >= 0`, and `elapsed >= totalDuration`, all items reach their final state for enter, and for exit whenever `itemCount >= 2 || itemDuration > 0`.

## Confirmed-rejected defect witnesses

`staggerCalculationsKernels.manifest.json` verifies that introducing any of these six defects causes proof verification to fail on the named law(s):

1. Dropping `Math.max(0, ...)` clamp -> fails `TotalDurationNonNegative` and `TotalDurationExactFormula`.
2. Omitting `+ 1` in `Math.floor(elapsed / itemDelay) + 1` -> fails `CompletionAtTotalDuration`.
3. Changing `idx >= itemCount - completedSteps` to `idx > itemCount - completedSteps` -> fails `ReversedSymmetry`.
4. Omitting exit inversion -> fails `EnterExitComplementAfterZero` and `BoundaryAtElapsedZero`.
5. Returning `1` instead of `0` completed steps for exit at `elapsed === 0` -> fails `BoundaryAtElapsedZero`.
6. Returning `itemCount` immediately for any `elapsed > 0` -> fails `PerIndexVisibilityFormula`.

## Upstream edge-case findings uncovered during formalization

Verification surfaced three concrete edge-case behaviors in upstream `stagger-calculations.ts` (left unchanged on this branch so `formal/react-motion` stays strictly additive; candidates for standalone upstream follow-up PRs):

1. **Single exiting item with `itemDuration === 0` and `itemDelay > 0` (`SingleExitingZeroDurationAnomaly`):**
   - _Proven in Dafny (pure calculation):_ for `itemCount === 1`, `itemDelay > 0`, `itemDuration === 0`, and `elapsed === 0`, `getStaggerTotalDurationKernel` returns `0` while `staggerItemsVisibilityAtTimeKernel` takes the `elapsed === 0` exit branch (`completedSteps = 0`) and returns `totalDuration: 0, itemsVisibility: [true]`.
   - _Unverified hook consequence (observed in `src/choreography/Stagger/useStaggerItemsVisibility.tsx`):_ on frame 0 (`elapsed = 0`), the hook checks `if (elapsed < result.totalDuration)` (`0 < 0` is `false`), skips scheduling another animation frame, and invokes `onMotionFinish()` while the single exiting item remains visible (`true`).
2. **Negative `itemDelay` shrinks `getStaggerTotalDuration` below `itemDuration` (`NegativeDelayReducesTotalDurationBelowItemDuration`):** In exact-real arithmetic (and in JS whenever `itemDelay * (itemCount - 1)` does not underflow relative to `itemDuration`), for `itemCount >= 2`, `itemDelay < 0`, and `itemDuration > 0`, `itemDelay * (itemCount - 1)` is negative, so `max(0, itemDelay * (itemCount - 1) + itemDuration) < itemDuration` (and can hit `0`). Because `staggerItemsVisibilityAtTime` treats `itemDelay <= 0` as immediate simultaneous start, the true total animation duration for simultaneous items is `max(0, itemDuration)`.
3. **Negative `elapsed` leaves `completedSteps` unclamped below `0`:** For `itemDelay > 0` and `elapsed < -itemDelay`, `Math.floor(elapsed / itemDelay) + 1 < 0`. Visibility flags still match `completedSteps = 0` (`idx < completedSteps` is false for all `idx >= 0`, and `idx >= itemCount - completedSteps` is false for all `idx < itemCount`), so this does not corrupt `itemsVisibility`, though clamping `completedSteps` to `[0, itemCount]` would make the internal invariant cleaner.

## Outside the proof boundary

- **IEEE 754 binary64 rounding and non-finite inputs:** Dafny's `real` is exact mathematical real arithmetic (`NaN`, `Infinity`, `-0`, and binary64 rounding are outside the model). Three concrete JavaScript boundary cases are documented and asserted in `staggerCalculationsKernels.test.ts`:
  1. `itemCount = 4, itemDelay = 0.7, itemDuration = 0` at `elapsed = totalDuration = 0.7 * 3 = 2.0999999999999996`: `elapsed / 0.7 = 2.9999999999999996`, so `Math.floor(elapsed / itemDelay) + 1 = 3` and production `staggerItemsVisibilityAtTime` returns `[true, true, true, false]` despite `elapsed === totalDuration` (whereas exact-real `CompletionAtTotalDuration` gives all `true`).
  2. `itemCount = 2, itemDelay = -2^-55, itemDuration = 1`: binary64 addition rounds `1 - 2^-55` back to `1`, so `totalDuration === itemDuration` rather than `< itemDuration`.
  3. Non-integer `itemCount` (e.g., `1.5`): outside the Dafny `int` domain; production `Array.from({ length: 1.5 })` truncates to length `1`, while the recursive integer-domain kernel produces length `2`.
- **React hook lifecycle and `requestAnimationFrame` scheduling:** `useStaggerItemsVisibility.tsx` effect timing and DOM/WAAPI execution are outside the Dafny model.

---

## 2. `choreographyTimingKernels`

Models the pure timing algebra of `src/choreography/choreography.ts` (`resolveChoreography`, `sequence`, `stagger`, `layer`, `hold`) over exact mathematical `real` timestamps with explicit unbounded (`iterations: Infinity`) tracking:

- **42 verified obligations, 0 errors**, 0 `assume`/`havoc`/`{:axiom}`, **6/6 defect mutations rejected** (`choreographyTimingKernels.manifest.json`).
- **Key proven laws:**
  - `activeSpanKernel`: zero duration always produces finite span `0` even for unbounded iterations (`0 * Infinity === 0` in WAAPI).
  - `atomTimingKernel`: `rawEnd = start + activeSpan + endDelay` preserves signed values mid-tree without premature clamping; `observableEnd = max(0, rawEnd)`.
  - `shiftSummaryKernel` / `parallelMaxKernel`: empty summaries (`hasEvent == false`) are transparent identities; `parallelMax` is commutative, associative, and propagates unboundedness.
  - `nextSequenceStartKernel` / `foldSequenceFromKernel`: empty subtrees never advance the sequence cursor or double gaps; steps after an unbounded predecessor fail with `afterUnbounded`; negative gaps that pull a step before `origin` fail with `beforeOrigin`; valid overlapping negative gaps preserve `totalExtent >= max(step ends)`.
  - `staggerRankKernel` / `memberStartKernel`: forward and reverse ranks are exact involutions (`rank_rev(i) == n - 1 - i`) and produce monotonic additive offsets `origin + memberDelay + rank * interval`.
  - `spacerKernel`: emits a zero-property timing spacer iff a finite authored event extends strictly beyond a finite paint end (`delay = maxPaintEnd`, `duration = authoredObs - maxPaintEnd`).
- **Differential test:** `choreographyTimingKernels.test.ts` checks production `resolveChoreography` against every kernel across finite/zero/infinite iterations, positive/zero/negative delays and `endDelay`, empty subtrees, negative-gap total extent, forward/reverse stagger, and trailing holds.

---

## 3. `choreographyFillKernels`

Models the fill-defaulting, chronological ordering, backward-fill stripping, and mixed-property atom partitioning pass in `src/choreography/choreography.ts`:

- **63 verified obligations, 0 errors**, 0 `assume`/`havoc`/`{:axiom}`, **5/5 defect mutations rejected** (`choreographyFillKernels.manifest.json`).
- **Key proven laws:**
  - `effectiveFillKernel`: preserves every authored fill verbatim (including `'auto'`), defaults omitted fill to `'both'` when choreographed or `signedStart > 0`, and leaves unchoreographed non-positive-start atoms untouched.
  - `withoutBackwardKernel`: maps `'both' -> 'forwards'`, `'backwards' -> 'none'`, leaves `'forwards'`, `'none'`, and `'auto'` unchanged, and is idempotent.
  - `stableOrderKernel`: stably sorts rows by `(signedStart, ordinal)` without dropping or duplicating any row.
  - `normalizeRowKernel` / `normalizeTimelineFillKernel`: never strips rows with `signedStart <= 0` or equal-start ties; preserves distinct `(effectTargetId, propertyId)` histories independently; strips backward fill on strictly later positive-start repeated properties; splits mixed repeated/fresh rows into `[repeated with strippedFill, fresh with original fill]` preserving every `(effectTargetId, signedStart, propertyId)` triple.
- **Differential test:** `choreographyFillKernels.test.ts` checks production `resolveChoreography` (including canonical `(target, pseudoElement)` scoping and independent `reducedMotion` fill normalization) against `effectiveFillKernel`, `withoutBackwardKernel`, `stableOrderKernel`, and `normalizeTimelineFillKernel`.
