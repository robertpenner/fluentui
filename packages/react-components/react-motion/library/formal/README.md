# `@fluentui/react-motion` Formal Verification

This directory contains LemmaScript + Dafny proofs for the pure parameter normalization and coupled-pose neutral-fill kernels used by `createPresenceComponent` and `createPresenceComponentVariant` (`src/factories/presenceParams.ts`).

No LemmaScript or Dafny packages are added to Fluent UI's `package.json` or `yarn.lock`. Verification runs via Penner's pinned toolchain (`lemmascript@0.6.18` and `dafny 4.11.0`).

## Running verification

From `/workspaces/penner`:

```bash
node scripts/lemmascript-verifier.mjs \
  /workspaces/fluentui/packages/react-components/react-motion/library/formal/presenceParamsKernels.manifest.json \
  --mutations
```

To regenerate the Dafny model after editing `presenceParamsKernels.ts`:

```bash
cd /workspaces/fluentui/packages/react-components/react-motion/library/formal && \
  node /workspaces/penner/apps/storybook/node_modules/lemmascript/tools/dist/lsc.js \
  regen --backend=dafny --time-limit=15 --extra-flags=--cores=2 presenceParamsKernels.ts
```

To run the Jest differential correspondence tests from `/workspaces/fluentui`:

```bash
yarn nx run react-motion:test --testPathPatterns=presenceParamsKernels.test.tsx
```

## Proof boundary and subset rationale

`src/factories/presenceParams.ts` operates on generic `Params extends Record<PropertyKey, unknown>` objects using `{ ...params }`, template-literal keys (`` `exit${suffix}` ``), and `String.prototype.toLowerCase()`, which are outside LemmaScript 0.6.18's TypeScript fragment (`.toLowerCase()` and generic `Record<PropertyKey, unknown>` spread/indexing fail extraction).

`presenceParamsKernels.ts` models the exact same operations over a canonical key universe using a three-state cell (`absent | undef | val(id)`) that distinguishes omitted keys, explicit own `undefined` properties, and defined values (including `0`, `false`, and `""`):

- `mergeCell`, `mergeParamObjects`, `mergeVariantStack`: JS object-spread precedence (`{ ...variantParams, ...runtimeParams }`) over arbitrary variant-nesting depth.
- `normalizeTimingCell`, `normalizeOutTiming`: the `.Out` opt-in timing gate (`options?.poseProps !== undefined`) and `applyOutTimingDefaults`.
- `applyCoupledPoseNeutralsKernel`: sequential group-by-group, endpoint-by-endpoint (`from`, `in`, `to`) neutral fill over arbitrary group and axis counts.

`presenceParamsKernels.test.tsx` checks exact own-key presence and value correspondence between these verified kernels and the production implementations (`applyOutTimingDefaults`, `applyCoupledPoseNeutrals`, `createPresenceComponent`, and `createPresenceComponentVariant`).

## Proven laws

All proofs verify with zero `assume`, `havoc`, `import`, or `{:axiom}` escapes, and every law with preconditions has a parameterless non-vacuity witness lemma.

- **Timing normalization and variant composition (`normalizeOutTiming`, `mergeParamObjects`, `mergeVariantStack`):**
  - `LegacyTimingIdentity`: `optIn === false` returns `params` unchanged.
  - `LegacyTimingVariantComposition`: `optIn === false` preserves single-layer and arbitrary-depth variant merges (`M(v, N(p, false)) == M(v, p)`).
  - `VariantMergeAssociative`: object-spread variant merge is associative across arbitrary nesting.
  - `OptInTimingPrecedence`: when `optIn === true`, explicit `exit*` values are preserved, defined ordinary timing values (including `0`) fill undefined/absent `exit*` slots, and both-undefined leaves `exit*` unchanged.
  - `TimingUnrelatedParamsPreserved`: non-`exit*` slots are never modified.
  - `TimingNormalizationIdempotent`: `N(N(p, b), b) == N(p, b)`.
- **Coupled-pose neutral fill (`applyCoupledPoseNeutralsKernel`):**
  - `CoupledExplicitValuePreservation` and `FillAxisPreservesVal`: defined inputs are never overwritten.
  - `CoupledUnmappedKeyPreservation`: keys outside all coupled groups are never modified.
  - `CoupledExactBehavior` and `GroupExactCell`: under `ValidCoupledGroups`, active endpoints fill omitted sibling axes that declare a defined `neutral`, inactive endpoints remain unchanged, axes without a defined `neutral` remain unchanged, and endpoint active status is invariant across the pass.
  - `CoupledGroupIsolation`: non-interference across distinct coupled groups.
  - `CoupledEndpointIsolation`: non-interference across distinct endpoints (`from`, `in`, `to`).
  - `CoupledNeutralFillIdempotent`: a second pass produces no further changes.
  - `CoupledVariantPrecedence`: running neutral fill on runtime params before variant merge fills omitted sibling axes of an active endpoint with `neutral` ahead of variant defaults while preserving variant defaults on unauthored endpoints.

## Confirmed-rejected defect witnesses

`presenceParamsKernels.manifest.json` verifies that mutating the kernel to introduce any of these five defects causes proof verification to fail on the named law:

1. Pre-fix ungated timing copy (ignoring `optIn === false`) -> fails `LegacyTimingIdentity`.
2. Overwriting an explicit `exit*` value during opt-in copy -> fails `OptInTimingPrecedence`.
3. Treating `0` as falsy/undefined during opt-in copy -> fails `OptInTimingPrecedence`.
4. Overwriting an explicit axis value during coupled neutral fill -> fails `FillAxisPreservesVal`.
5. Running coupled neutral fill on an inactive endpoint -> fails `GroupExactCell`.

## Explicit preconditions and out-of-scope boundaries

- **Disjoint pose keys:** `ValidCoupledGroups` assumes mapped pose keys are pairwise distinct across coupled groups, axes, and endpoint roles (`from`, `in`, `to`).
- **Own data keys:** correspondence assumes ordinary own data properties with no `Object.prototype` property-name collisions (e.g., mapping `from: 'toString'` on `{}` would see `Object.prototype.toString` in production `next[k] !== undefined`).
- **Outside the proof boundary:** TypeScript conditional/distributive union soundness (checked by the 8-shape `Sound` corpus in `src/factories/createPresenceComponent.test.tsx`), React hook lifecycle and effect timing, and Web Animations API DOM side effects.
