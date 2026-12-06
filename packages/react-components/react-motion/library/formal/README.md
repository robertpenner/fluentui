# `@fluentui/react-motion` Formal Verification

This directory contains LemmaScript + Dafny proofs for pure decision and state-transition kernels in `@fluentui/react-motion`:

1. **`presenceParamsKernels`** — parameter normalization, variant composition, and coupled-pose neutral fill for `createPresenceComponent` and `createPresenceComponentVariant` (`src/factories/presenceParams.ts`).
2. **`childMappingKernels`** — child mapping merge, 3-way enter/retain/exit classification, stabilization, and prune/re-entry behavior for `PresenceGroup` (`src/utils/groups/mergeChildMappings.ts`, `src/utils/groups/getNextChildMapping.ts`).

No LemmaScript or Dafny packages are added to Fluent UI's `package.json` or `yarn.lock`. Verification runs via Penner's pinned toolchain (`lemmascript@0.6.18` and `dafny 4.11.0`).

## Running verification

From `/workspaces/penner`:

```bash
node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion/library/formal/presenceParamsKernels.manifest.json \
  --mutations

node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion/library/formal/childMappingKernels.manifest.json \
  --mutations
```

To regenerate a Dafny model after editing its kernel `.ts` file (matching `regenScript` in each manifest, using Penner's pinned `lsc`):

```bash
cd /workspaces/fluentui/packages/react-components/react-motion/library/formal && \
  node /workspaces/penner/apps/storybook/node_modules/lemmascript/tools/dist/lsc.js \
  regen --backend=dafny --time-limit=15 --extra-flags=--cores=2 presenceParamsKernels.ts

cd /workspaces/fluentui/packages/react-components/react-motion/library/formal && \
  node /workspaces/penner/apps/storybook/node_modules/lemmascript/tools/dist/lsc.js \
  regen --backend=dafny --time-limit=20 --extra-flags=--cores=2 childMappingKernels.ts
```

To run the Jest differential correspondence tests from `/workspaces/fluentui`:

```bash
yarn nx run react-motion:test --testPathPatterns="presenceParamsKernels.test.tsx|childMappingKernels.test.tsx"
```

## 1. Presence parameter kernels (`presenceParamsKernels.ts`)

### Proof boundary and subset rationale

`src/factories/presenceParams.ts` operates on generic `Params extends Record<PropertyKey, unknown>` objects using `{ ...params }`, template-literal keys (`` `exit${suffix}` ``), and `String.prototype.toLowerCase()`, which are outside LemmaScript 0.6.18's TypeScript fragment (`.toLowerCase()` and generic `Record<PropertyKey, unknown>` spread/indexing fail extraction).

`presenceParamsKernels.ts` models the exact same operations over a canonical string-key universe using a three-state cell (`absent | undef | val(id)`) that distinguishes omitted keys, explicit own enumerable `undefined` properties, and defined own enumerable values (including `0`, `-0`, `false`, and `""`):

- `mergeCell`, `mergeParamObjects`, `mergeVariantStack`: JS object-spread precedence (`{ ...variantParams, ...runtimeParams }`) over enumerable own string keys and arbitrary variant-nesting depth.
- `normalizeTimingCell`, `normalizeOutTiming`: the `.Out` opt-in timing gate (`options?.poseProps !== undefined`) and `applyOutTimingDefaults`.
- `applyCoupledPoseNeutralsKernel`: sequential group-by-group, endpoint-by-endpoint (`from`, `in`, `to`) neutral fill over arbitrary group and axis counts.
- `isKeyOmitted`, `omitMotionParamsKernel`, `shouldOmitInSlot`, `shouldOmitOutSlot`, `stripInParams`, `stripOutParams`: runtime directional stripping on `.In` (mapped `to` and defined `in` keys, plus `exitDuration`/`exitEasing`/`exitDelay` iff flattened `poseProps` is non-empty) and `.Out` (mapped `from` and defined `in` keys, never timing keys).
- `applyVariantLayerFrom`, `applyVariantStackWithNeutrals`, `runDirectionalIn`, `runDirectionalOut`: complete `.In` and `.Out` runtime pipelines composing directional stripping, `.Out` timing normalization, coupled neutral fill, and arbitrary-depth variant default merges.

`presenceParamsKernels.test.tsx` checks exact own-key presence and `Object.is` value correspondence between these verified kernels and the production implementations (`omitMotionParams`, `applyOutTimingDefaults`, `applyCoupledPoseNeutrals`, `createPresenceComponent` including `.In`/`.Out`, and nested `createPresenceComponentVariant`).

### Proven laws

All 162 obligations verify with zero `assume`, `havoc`, `import`, or `{:axiom}` escapes, and every law with preconditions has a parameterless non-vacuity witness lemma.

- **Timing normalization and variant composition (`normalizeOutTiming`, `mergeParamObjects`, `mergeVariantStack`):**
  - `LegacyTimingIdentity`: `optIn === false` returns `params` unchanged.
  - `LegacyTimingVariantComposition`: `optIn === false` preserves single-layer and arbitrary-depth variant merges (`M(v, N(p, false)) == M(v, p)`).
  - `VariantMergeAssociative`: object-spread variant merge is associative across arbitrary nesting.
  - `OptInTimingPrecedence`: when `optIn === true`, explicit `exit*` values are preserved, defined ordinary timing values (including `0`) fill undefined/absent `exit*` slots, and both-undefined leaves `exit*` unchanged.
  - `TimingUnrelatedParamsPreserved`: non-`exit*` slots are never modified.
  - `TimingNormalizationIdempotent`: `N(N(p, b), b) == N(p, b)`.
- **Coupled-pose neutral fill (`applyCoupledPoseNeutralsKernel`):**
  - `GroupEndpointActiveSpec`: executable `isGroupEndpointActive` matches the independent existential specification `GroupEndpointHasVal`.
  - `CoupledExplicitValuePreservation` and `FillAxisPreservesVal`: defined inputs are never overwritten.
  - `CoupledUnmappedKeyPreservation`: keys outside all coupled groups are never modified.
  - `CoupledExactBehavior` and `GroupExactCell`: under `ValidCoupledGroups`, active endpoints (per independent `GroupEndpointHasVal`) fill omitted sibling axes that declare a defined `neutral`, inactive endpoints remain unchanged, axes without a defined `neutral` remain unchanged, and endpoint active status is invariant across the pass.
  - `CoupledGroupIsolation`: non-interference across distinct coupled groups.
  - `CoupledEndpointIsolation`: non-interference across distinct endpoints (`from`, `in`, `to`).
  - `CoupledNeutralFillIdempotent`: a second pass produces no further changes.
  - `CoupledVariantPrecedence`: running neutral fill on runtime params before variant merge fills omitted sibling axes of an active endpoint with `neutral` ahead of variant defaults, preserves variant defaults on unauthored endpoints where `runtimeParams[k]` is `absent`, and lets an explicit own `undefined` (`runtimeParams[k].undef?`) on an unauthored endpoint mask the variant default (matching JS object spread).
- **Directional stripping and end-to-end `.In`/`.Out` pipelines (`omitMotionParamsKernel`, `stripInParams`, `stripOutParams`, `runDirectionalIn`, `runDirectionalOut`):**
  - `OmitMotionParamsExact`: `omitMotionParamsKernel` sets every omitted index to `absent`, preserves all other cells, and is idempotent.
  - `EmptyPosePropsPreservesAll`: when flattened `poseProps` is empty (`[]`), `stripInParams` and `stripOutParams` return `params` unchanged, so `poseProps: []` preserves `exitDuration`, `exitEasing`, and `exitDelay` on `.In`.
  - `NonEmptyPosePropsInStrippingExact`: when flattened `poseProps` is non-empty, `stripInParams` sets all mapped `to`, defined `in`, and `exit*` timing keys to `absent`, while preserving mapped `from`, ordinary timing, and unmapped keys.
  - `OutStrippingExact`: `stripOutParams` sets all mapped `from` and defined `in` keys to `absent`, while preserving mapped `to`, all six timing keys, and unmapped keys.
  - `DirectionalStrippingIdempotent`: `stripInParams` and `stripOutParams` are idempotent.
  - `StrippedCallerEndpointCannotActivateCoupledNeutrals`: stripping runs before coupled neutral fill, so active caller values passed on stripped endpoints (`to`/`in` on `.In`; `from`/`in` on `.Out`) never activate coupled neutral fills on sibling axes of those endpoints.
  - `StrippedCallerPropPreservesVariantDefault`: stripped caller slots become `absent` (matching `delete` before spread) rather than `undef`, so single-layer variant defaults on stripped scalar pose and `.In` `exit*` keys survive intact regardless of caller input.
  - `DirectionalOutPipelineTimingAndPose`: on `.Out` with `optIn === true`, caller ordinary timing forwards into omitted/undefined `exit*` slots ahead of variant defaults (while explicit caller `exit*` values win), and active caller `to` pose keys survive stripping and timing normalization to trigger `to`-endpoint neutral fill ahead of variant defaults.
  - `InnerVariantEndpointOverridesOuterSiblingDefault`: across a two-layer variant stack, when the inner variant activates a coupled endpoint and leaves a sibling axis omitted, the intermediate coupled neutral fill runs before merging the outer variant so the neutral value overrides a competing outer variant default on that sibling axis.
  - `LegacyDirectionalOutTimingIdentity`: when `optIn === false` and `mappings` / `coupledGroups` are empty (legacy `createPresenceComponent` without `poseProps`), `runDirectionalOut` matches raw `mergeVariantStack` exactly across arbitrary variant depth without forwarding ordinary timing into `exit*`.
  - `VariantLayerFromLength`, `VariantStackWithNeutralsLength`, `DirectionalInLength`, `DirectionalOutLength`: length preservation through arbitrary-depth variant stacks and directional pipelines.

### Confirmed-rejected defect witnesses

`presenceParamsKernels.manifest.json` verifies that mutating the kernel to introduce any of these thirteen defects causes proof verification to fail on the named law(s):

1. Pre-fix ungated timing copy (ignoring `optIn === false`) -> fails `LegacyTimingIdentity`.
2. Overwriting an explicit `exit*` value during opt-in copy -> fails `OptInTimingPrecedence`.
3. Treating `0` as falsy/undefined during opt-in copy -> fails `OptInTimingPrecedence`.
4. Overwriting an explicit axis value during coupled neutral fill -> fails `FillAxisPreservesVal`.
5. Running coupled neutral fill on an inactive endpoint -> fails `GroupExactCell`.
6. Disabling endpoint activation (`isGroupEndpointActive` returns `false`) -> fails `GroupEndpointActiveSpec`.
7. Stripping `exit*` timing keys on `.In` even when `poseProps` is empty -> fails `EmptyPosePropsPreservesAll`.
8. Stripping active `from` keys instead of opposite `to` keys on `.In` -> fails `NonEmptyPosePropsInStrippingExact`.
9. Setting stripped keys to `undef` instead of `absent` on `.In` (masking variant defaults) -> fails `StrippedCallerPropPreservesVariantDefault`.
10. Skipping runtime stripping before coupled neutral fill on `.In` -> fails `StrippedCallerEndpointCannotActivateCoupledNeutrals`.
11. Ignoring `omittedKeys` in `omitMotionParamsKernel` (`isKeyOmitted` returns `false`) -> fails `OmitMotionParamsExact`.
12. Skipping intermediate coupled neutral fill between outer and inner variant layers -> fails `InnerVariantEndpointOverridesOuterSiblingDefault`.
13. Forwarding ordinary timing on `.Out` even when `optIn === false` -> fails `LegacyDirectionalOutTimingIdentity`.

### Explicit preconditions and out-of-scope boundaries

- **Disjoint pose and timing keys:** `ValidPoseMappings`, `ValidCoupledGroups`, and `PoseDisjointFromTiming` assume mapped pose keys are pairwise distinct across mappings, coupled groups, axes, and endpoint roles (`from`, `in`, `to`), and disjoint from the six timing keys (`duration`, `exitDuration`, `easing`, `exitEasing`, `delay`, `exitDelay`).
- **Own enumerable properties and prototype isolation:** `omitMotionParams`, `applyOutTimingDefaults`, and `applyCoupledPoseNeutrals` check `Object.prototype.hasOwnProperty.call` before reading or deleting a slot, so inherited `Object.prototype` properties do not activate timing copies or coupled groups (verified by differential tests). The kernel models finite own enumerable string keys; non-enumerable properties, getters with side effects, and symbol keys are outside the model.
- **Outside the proof boundary:** TypeScript conditional/distributive union soundness (checked by the type-test corpus in `src/factories/createPresenceComponent.test.tsx`), `poseProps` runtime deep-snapshotting (`snapshotPoseProps`), React hook lifecycle and effect timing, and Web Animations API DOM side effects.

## 2. `PresenceGroup` child mapping kernels (`childMappingKernels.ts`)

### Proof boundary and subset rationale

`src/utils/groups/mergeChildMappings.ts` and `src/utils/groups/getNextChildMapping.ts` operate on `Record<string, PresenceGroupChildItem>` objects using `for (... in ...)`, `key in obj`, and `Object.entries(...)` with React element references.

`childMappingKernels.ts` models an ordered mapping with distinct keys as `readonly ChildEntry[]` (interning normalized React keys and React elements injectively to integers):

- `mergeChildMappingsKernel` (via `mergeChildMappingsFrom` and `insertBeforeKeyFrom`): pure right-fold implementation of `mergeChildMappings` — starts from `next` and folds `prev` right-to-left, skipping shared keys, appending the final `prev`-only entry, and inserting each earlier `prev`-only entry immediately before its immediate successor in `prev`.
- `getNextChildMappingKernel` (via `classifyNextChild`): 3-way transition classifier over the merged mapping (shared -> `next` verbatim, entering -> `appear: true, visible: true`, exiting -> `visible: false`).
- `removeKeyKernel` (via `removeKeyFrom`): models `PresenceGroup`'s `delete childMapping[childKey]` pruning step when an exit completes.

`childMappingKernels.test.tsx` checks exact key-order and entry correspondence against production `mergeChildMappings` and `getNextChildMapping` across all ordered subsets of 3 React-prefixed keys, reordered-anchor/trailing-suffix topologies, 2-step stabilization, re-entry before/after pruning, and `getChildMapping` integration.

### Proven laws

All 89 obligations verify with zero `assume`, `havoc`, `import`, or `{:axiom}` escapes, and every law has a parameterless non-vacuity witness lemma:

- **Merge laws (`mergeChildMappingsKernel`, `mergeChildMappingsFrom`, `insertBeforeKeyFrom`):**
  - `InsertBeforeKeySliceSpec` and `MergeFromInvariant`: exact slice-insertion and right-fold invariants.
  - `MergeKeySetUnionAndDistinct`: output keys are distinct and equal `KeySet(prev) + KeySet(next)`.
  - `MergeNextOrderPreserved`: projecting the merged output onto `KeySet(next)` reproduces `next` in exact order.
  - `MergeAnchoredRunPlacement`: every maximal `prev`-only run `prev[a..b]` followed by an anchor `prev[b]` in `next` appears contiguously immediately before `prev[b]` in the merged output, even when `next` reorders anchors.
  - `MergeTrailingSuffixPlacement`: an unanchored trailing `prev`-only run is the exact suffix of the merged output.
  - `MergeDisjointAndEmpty`: disjoint inputs concatenate as `next + prev` (covering empty `prev` and empty `next`).
  - `MergeValuePrecedence`: `next` wins on shared keys; `prev` is preserved on `prev`-only keys.
  - `MergeIdempotence`: `M(P, P) == P` and `M(M(P, N), N) == M(P, N)`.
- **Transition and lifecycle laws (`getNextChildMappingKernel`, `removeKeyKernel`):**
  - `NextMappingPreservesMergeKeyOrder`: `getNextChildMapping` preserves the exact key order and distinctness of `mergeChildMappings`.
  - `NextMappingSharedRowVerbatim`: shared keys take `next[k]` verbatim regardless of `prev[k]`'s visibility/appear flags.
  - `NextMappingEnteringRowFlags`: entering (`next`-only) keys force `appear: true, visible: true` while preserving `elementId` and `unmountOnExit`.
  - `NextMappingExitingRowFlags`: exiting (`prev`-only) keys force `visible: false` while preserving `elementId`, `appear`, and `unmountOnExit`.
  - `NextMappingIdempotenceAndStabilization`: `T(P, P) == P`, and when `next` satisfies `CanonicalRow` (`!appear && visible`, matching `getChildMapping` output), repeated updates with fixed `next` stabilize at update 2 (`T^3 == T^2`, with witness showing `T^2 != T` when an entering key clears `appear: true` to `false`).
  - `ReentryBeforeAndAfterPruning`: under `CanonicalRow` for `next`, re-adding an exiting key before `handleExit` prunes it sets `visible: true, appear: false`; re-adding it after pruning sets `visible: true, appear: true`.

### Confirmed-rejected defect witnesses

`childMappingKernels.manifest.json` verifies that mutating `childMappingKernels.ts` to introduce any of these five defects causes verification to fail on the named law:

1. Inserting an anchored `prev`-only run after its anchor instead of before it -> fails `InsertBeforeKeySliceSpec`.
2. Dropping the unanchored trailing `prev`-only suffix instead of appending it -> fails `MergeFromInvariant`.
3. Choosing `prev`'s entry over `next`'s entry on shared keys -> fails `MergeFromInvariant`.
4. Treating retained shared keys as newly entering (`appear: true`) -> fails `NextMappingSharedRowVerbatim`.
5. Leaving exiting `prev`-only keys visible instead of setting `visible: false` -> fails `NextMappingExitingRowFlags`.

### Explicit preconditions and production findings

- **Key-domain precondition (`getChildMapping`):** correspondence requires string keys that enumerate in insertion order and do not collide with `Object.prototype`. Production `getChildMapping` satisfies both because `React.Children.toArray` prefixes every key with `.` (e.g., `.$1`, `.$toString`). Calling raw `mergeChildMappings({}, { toString: row })` throws `TypeError` because `nextKeysPending` is a plain `{}` inheriting `Object.prototype`, and raw numeric keys (`"2"`, `"1"`) enumerate in ascending integer order (`"1"`, `"2"`). Both boundary behaviors are documented by tests in `childMappingKernels.test.tsx`.
- **Re-entry `appear` asymmetry:** verified by `ReentryBeforeAndAfterPruning` (under `CanonicalRow` for `next`) — re-adding a child while its exit is still mounted yields `appear: false` (shared key), whereas re-adding after `handleExit` prunes the key yields `appear: true` (entering key).
- **`PresenceGroup` `handleExit` lacks a generation guard (shell observation, outside the pure kernel):** in `src/components/PresenceGroup.tsx`, `handleExit(childKey)` checks only `if (childKey in currentChildMapping) return;` before deleting `childKey` from state, without tagging exit callbacks with an exit generation. If an older exit animation's `onExit` callback were delivered after a `remove(k) -> re-add(k) -> remove(k)` cycle (rather than being cancelled/dropped by the motion component), `handleExit` would delete `k` prematurely before the second exit finishes. `childMappingKernels.test.tsx` demonstrates this defensive scenario with a mock child component that fires a captured stale `onExit` callback.
