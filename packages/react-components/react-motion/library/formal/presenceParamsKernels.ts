//@ backend dafny

/**
 * Three-state representation of a single property slot on a JS parameter object:
 * - `absent`: property is not an own property on the object
 * - `undef`: own property is present with value `undefined`
 * - `val`: own property is defined (covers `0`, `false`, `""`, and all other non-undefined values via `id`)
 */
export type ParamCell =
  | { readonly kind: 'absent' }
  | { readonly kind: 'undef' }
  | { readonly kind: 'val'; readonly id: number };

/**
 * Canonical slot indices for the three ordinary/exit timing pairs in `BasePresenceParams`.
 */
export type TimingSlotMap = {
  readonly durationIdx: number;
  readonly exitDurationIdx: number;
  readonly easingIdx: number;
  readonly exitEasingIdx: number;
  readonly delayIdx: number;
  readonly exitDelayIdx: number;
};

/**
 * Canonical slot mapping for a single axis inside a coupled multi-axis pose group.
 * `inIdx === -1` represents an omitted `in` endpoint key.
 */
export type CoupledAxisSpec = {
  readonly fromIdx: number;
  readonly inIdx: number;
  readonly toIdx: number;
  readonly neutral: ParamCell;
};

/**
 * Models JS object-spread precedence (`{ ...variantParams, ...runtimeParams }`) for a single key:
 * an absent runtime key inherits `variantCell`; an own `undef` or defined `val` overrides it.
 */
export function mergeCell(variantCell: ParamCell, runtimeCell: ParamCell): ParamCell {
  //@ verify
  return runtimeCell.kind === 'absent' ? variantCell : runtimeCell;
}

/**
 * Pointwise object spread `{ ...variantParams, ...runtimeParams }` over a shared key universe.
 */
export function mergeParamObjects(
  variantParams: readonly ParamCell[],
  runtimeParams: readonly ParamCell[],
): ParamCell[] {
  //@ verify
  //@ requires variantParams.length === runtimeParams.length
  //@ ensures \result.length === variantParams.length
  return variantParams.map((variantCell, idx) => mergeCell(variantCell, runtimeParams[idx]));
}

/**
 * Applies a stack of nested variant default layers (outermost-last, matching nested
 * `createPresenceComponentVariant` calls) before `runtimeParams`.
 */
export function mergeVariantStack(
  layers: readonly (readonly ParamCell[])[],
  runtimeParams: readonly ParamCell[],
): ParamCell[] {
  //@ verify
  //@ requires forall(i: nat, i < layers.length ==> layers[i].length === runtimeParams.length)
  //@ ensures \result.length === runtimeParams.length
  //@ decreases layers.length
  if (layers.length === 0) {
    return runtimeParams.map(cell => cell);
  }
  const rest = mergeVariantStack(layers.slice(1), runtimeParams);
  return mergeParamObjects(layers[0], rest);
}

/**
 * Single timing-channel forwarding step: when `optIn` is true, fills an undefined `exit*` target
 * with a defined source value (`kind === 'val'`, including `0`, `false`, and `""`).
 */
export function normalizeTimingCell(source: ParamCell, target: ParamCell, optIn: boolean): ParamCell {
  //@ verify
  if (optIn && target.kind !== 'val' && source.kind === 'val') {
    return source;
  }
  return target;
}

/**
 * Models `createPresenceComponent`'s `.Out` timing normalization gate + `applyOutTimingDefaults`.
 */
export function normalizeOutTiming(params: readonly ParamCell[], slots: TimingSlotMap, optIn: boolean): ParamCell[] {
  //@ verify
  //@ requires 0 <= slots.durationIdx && slots.durationIdx < params.length
  //@ requires 0 <= slots.exitDurationIdx && slots.exitDurationIdx < params.length
  //@ requires 0 <= slots.easingIdx && slots.easingIdx < params.length
  //@ requires 0 <= slots.exitEasingIdx && slots.exitEasingIdx < params.length
  //@ requires 0 <= slots.delayIdx && slots.delayIdx < params.length
  //@ requires 0 <= slots.exitDelayIdx && slots.exitDelayIdx < params.length
  //@ requires slots.exitDurationIdx !== slots.exitEasingIdx
  //@ requires slots.exitDurationIdx !== slots.exitDelayIdx
  //@ requires slots.exitEasingIdx !== slots.exitDelayIdx
  //@ requires slots.exitDurationIdx !== slots.durationIdx
  //@ requires slots.exitDurationIdx !== slots.easingIdx
  //@ requires slots.exitDurationIdx !== slots.delayIdx
  //@ requires slots.exitEasingIdx !== slots.durationIdx
  //@ requires slots.exitEasingIdx !== slots.easingIdx
  //@ requires slots.exitEasingIdx !== slots.delayIdx
  //@ requires slots.exitDelayIdx !== slots.durationIdx
  //@ requires slots.exitDelayIdx !== slots.easingIdx
  //@ requires slots.exitDelayIdx !== slots.delayIdx
  //@ ensures \result.length === params.length
  return params.map((cell, idx) => {
    if (idx === slots.exitDurationIdx) {
      return normalizeTimingCell(params[slots.durationIdx], cell, optIn);
    }
    if (idx === slots.exitEasingIdx) {
      return normalizeTimingCell(params[slots.easingIdx], cell, optIn);
    }
    if (idx === slots.exitDelayIdx) {
      return normalizeTimingCell(params[slots.delayIdx], cell, optIn);
    }
    return cell;
  });
}

/**
 * Selects the slot index for endpoint role `ep` (`0 = from`, `1 = in`, `2 = to`).
 */
export function endpointKey(axis: CoupledAxisSpec, ep: number): number {
  //@ verify
  if (ep === 0) {
    return axis.fromIdx;
  }
  if (ep === 1) {
    return axis.inIdx;
  }
  return axis.toIdx;
}

/**
 * Returns whether any axis in `group` has a defined value for endpoint `ep`.
 */
export function isGroupEndpointActive(
  params: readonly ParamCell[],
  group: readonly CoupledAxisSpec[],
  ep: number,
): boolean {
  //@ verify
  return group.some(axis => {
    const key = endpointKey(axis, ep);
    return key >= 0 && key < params.length && params[key].kind === 'val';
  });
}

/**
 * Finds the first axis in `group` whose endpoint `ep` maps to `idx`, starting from `axisIndex`,
 * and returns its neutral cell if `neutral.kind === 'val'`; otherwise returns `current`.
 */
export function fillAxisForKeyFrom(
  current: ParamCell,
  group: readonly CoupledAxisSpec[],
  ep: number,
  idx: number,
  axisIndex: number,
): ParamCell {
  //@ verify
  //@ requires 0 <= axisIndex && axisIndex <= group.length
  //@ decreases group.length - axisIndex
  if (axisIndex >= group.length) {
    return current;
  }
  const axis = group[axisIndex];
  const key = endpointKey(axis, ep);
  if (key === idx && current.kind !== 'val' && axis.neutral.kind === 'val') {
    return axis.neutral;
  }
  return fillAxisForKeyFrom(current, group, ep, idx, axisIndex + 1);
}

/**
 * Applies coupled-pose neutral fill for one `(group, ep)` pair without mutating `params`.
 */
export function applyCoupledEndpoint(
  params: readonly ParamCell[],
  group: readonly CoupledAxisSpec[],
  ep: number,
): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  if (!isGroupEndpointActive(params, group, ep)) {
    return params.map(cell => cell);
  }
  return params.map((cell, idx) => fillAxisForKeyFrom(cell, group, ep, idx, 0));
}

/**
 * Applies coupled-pose neutral fill across `from` (0), `in` (1), and `to` (2) for one group.
 */
export function applyCoupledGroup(params: readonly ParamCell[], group: readonly CoupledAxisSpec[]): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  const afterFrom = applyCoupledEndpoint(params, group, 0);
  const afterIn = applyCoupledEndpoint(afterFrom, group, 1);
  return applyCoupledEndpoint(afterIn, group, 2);
}

/**
 * Applies coupled-pose neutral fill sequentially from `groupIndex` through the end of `coupledGroups`.
 */
export function applyCoupledGroupsFrom(
  params: readonly ParamCell[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
  groupIndex: number,
): ParamCell[] {
  //@ verify
  //@ requires 0 <= groupIndex && groupIndex <= coupledGroups.length
  //@ ensures \result.length === params.length
  //@ decreases coupledGroups.length - groupIndex
  if (groupIndex >= coupledGroups.length) {
    return params.map(cell => cell);
  }
  const afterGroup = applyCoupledGroup(params, coupledGroups[groupIndex]);
  return applyCoupledGroupsFrom(afterGroup, coupledGroups, groupIndex + 1);
}

/**
 * Models `applyCoupledPoseNeutrals` over arbitrary coupled-group and axis counts.
 */
export function applyCoupledPoseNeutralsKernel(
  params: readonly ParamCell[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  return applyCoupledGroupsFrom(params, coupledGroups, 0);
}

/**
 * Returns whether `idx` appears in `omittedKeys`.
 */
export function isKeyOmitted(idx: number, omittedKeys: readonly number[]): boolean {
  //@ verify
  return omittedKeys.some(key => key === idx);
}

/**
 * Models `omitMotionParams(params, omittedKeys)`: removes own keys in `omittedKeys`
 * (setting their slots to `absent`, matching `delete next[key]`) without mutating `params`.
 */
export function omitMotionParamsKernel(params: readonly ParamCell[], omittedKeys: readonly number[]): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  return params.map((cell, idx) => (isKeyOmitted(idx, omittedKeys) ? { kind: 'absent' } : cell));
}

/**
 * Returns whether slot `idx` is stripped on `.In` given flattened pose mappings `mappings`
 * and timing slot indices `slots`: strips mapped `to` and defined `in` slots, and strips
 * `exitDuration`/`exitEasing`/`exitDelay` iff `mappings.length > 0`.
 */
export function shouldOmitInSlot(idx: number, mappings: readonly CoupledAxisSpec[], slots: TimingSlotMap): boolean {
  //@ verify
  const omittedPose = mappings.some(axis => axis.toIdx === idx || (axis.inIdx >= 0 && axis.inIdx === idx));
  if (omittedPose) {
    return true;
  }
  if (mappings.length > 0) {
    return idx === slots.exitDurationIdx || idx === slots.exitEasingIdx || idx === slots.exitDelayIdx;
  }
  return false;
}

/**
 * Returns whether slot `idx` is stripped on `.Out` given flattened pose mappings `mappings`:
 * strips mapped `from` and defined `in` slots, never timing slots.
 */
export function shouldOmitOutSlot(idx: number, mappings: readonly CoupledAxisSpec[]): boolean {
  //@ verify
  return mappings.some(axis => axis.fromIdx === idx || (axis.inIdx >= 0 && axis.inIdx === idx));
}

/**
 * Models `.In` runtime parameter stripping (`omitMotionParams(params, inOmittedPoseKeys)`).
 */
export function stripInParams(
  params: readonly ParamCell[],
  mappings: readonly CoupledAxisSpec[],
  slots: TimingSlotMap,
): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  return params.map((cell, idx) => (shouldOmitInSlot(idx, mappings, slots) ? { kind: 'absent' } : cell));
}

/**
 * Models `.Out` runtime parameter stripping (`omitMotionParams(params, outOmittedPoseKeys)`).
 */
export function stripOutParams(params: readonly ParamCell[], mappings: readonly CoupledAxisSpec[]): ParamCell[] {
  //@ verify
  //@ ensures \result.length === params.length
  return params.map((cell, idx) => (shouldOmitOutSlot(idx, mappings) ? { kind: 'absent' } : cell));
}

/**
 * Applies nested variant layers `layers[0 .. layerIndex - 1]` from innermost (`layerIndex - 1`)
 * outward to `0`, running `applyCoupledPoseNeutralsKernel` after each `{ ...variant, ...current }` merge.
 */
export function applyVariantLayerFrom(
  layers: readonly (readonly ParamCell[])[],
  current: readonly ParamCell[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
  layerIndex: number,
): ParamCell[] {
  //@ verify
  //@ requires 0 <= layerIndex && layerIndex <= layers.length
  //@ requires forall(i: nat, i < layers.length ==> layers[i].length === current.length)
  //@ ensures \result.length === current.length
  //@ decreases layerIndex
  if (layerIndex === 0) {
    return current.map(cell => cell);
  }
  const merged = mergeParamObjects(layers[layerIndex - 1], current);
  const next = applyCoupledPoseNeutralsKernel(merged, coupledGroups);
  const remaining = layerIndex - 1;
  return applyVariantLayerFrom(layers, next, coupledGroups, remaining);
}

/**
 * Models nested `createPresenceComponentVariant` wrapping around `createPresenceComponent`'s
 * `presenceFn` (`applyCoupledPoseNeutrals` at each layer around `{ ...variantParams, ...runtimeParams }`).
 */
export function applyVariantStackWithNeutrals(
  layers: readonly (readonly ParamCell[])[],
  runtimeParams: readonly ParamCell[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
): ParamCell[] {
  //@ verify
  //@ requires forall(i: nat, i < layers.length ==> layers[i].length === runtimeParams.length)
  //@ ensures \result.length === runtimeParams.length
  const initial = applyCoupledPoseNeutralsKernel(runtimeParams, coupledGroups);
  return applyVariantLayerFrom(layers, initial, coupledGroups, layers.length);
}

/**
 * Models the complete `.In` runtime parameter pipeline:
 * strip `.In`-omitted keys -> nested variant neutral fill and default merge.
 */
export function runDirectionalIn(
  layers: readonly (readonly ParamCell[])[],
  runtimeParams: readonly ParamCell[],
  mappings: readonly CoupledAxisSpec[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
  slots: TimingSlotMap,
): ParamCell[] {
  //@ verify
  //@ requires forall(i: nat, i < layers.length ==> layers[i].length === runtimeParams.length)
  //@ ensures \result.length === runtimeParams.length
  const stripped = stripInParams(runtimeParams, mappings, slots);
  return applyVariantStackWithNeutrals(layers, stripped, coupledGroups);
}

/**
 * Models the complete `.Out` runtime parameter pipeline:
 * strip `.Out`-omitted keys -> `.Out` timing normalization -> nested variant neutral fill and default merge.
 */
export function runDirectionalOut(
  layers: readonly (readonly ParamCell[])[],
  runtimeParams: readonly ParamCell[],
  mappings: readonly CoupledAxisSpec[],
  coupledGroups: readonly (readonly CoupledAxisSpec[])[],
  slots: TimingSlotMap,
  optIn: boolean,
): ParamCell[] {
  //@ verify
  //@ requires forall(i: nat, i < layers.length ==> layers[i].length === runtimeParams.length)
  //@ requires 0 <= slots.durationIdx && slots.durationIdx < runtimeParams.length
  //@ requires 0 <= slots.exitDurationIdx && slots.exitDurationIdx < runtimeParams.length
  //@ requires 0 <= slots.easingIdx && slots.easingIdx < runtimeParams.length
  //@ requires 0 <= slots.exitEasingIdx && slots.exitEasingIdx < runtimeParams.length
  //@ requires 0 <= slots.delayIdx && slots.delayIdx < runtimeParams.length
  //@ requires 0 <= slots.exitDelayIdx && slots.exitDelayIdx < runtimeParams.length
  //@ requires slots.exitDurationIdx !== slots.exitEasingIdx
  //@ requires slots.exitDurationIdx !== slots.exitDelayIdx
  //@ requires slots.exitEasingIdx !== slots.exitDelayIdx
  //@ requires slots.exitDurationIdx !== slots.durationIdx
  //@ requires slots.exitDurationIdx !== slots.easingIdx
  //@ requires slots.exitDurationIdx !== slots.delayIdx
  //@ requires slots.exitEasingIdx !== slots.durationIdx
  //@ requires slots.exitEasingIdx !== slots.easingIdx
  //@ requires slots.exitEasingIdx !== slots.delayIdx
  //@ requires slots.exitDelayIdx !== slots.durationIdx
  //@ requires slots.exitDelayIdx !== slots.easingIdx
  //@ requires slots.exitDelayIdx !== slots.delayIdx
  //@ ensures \result.length === runtimeParams.length
  const stripped = stripOutParams(runtimeParams, mappings);
  const timed = normalizeOutTiming(stripped, slots, optIn);
  return applyVariantStackWithNeutrals(layers, timed, coupledGroups);
}
