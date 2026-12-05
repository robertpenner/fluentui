//@ backend dafny

/**
 * Pure value-level model of one entry in `PresenceGroupChildMapping`.
 * Normalized React child keys and React element identities are interned injectively to integers.
 */
export type ChildEntry = {
  readonly key: number;
  readonly elementId: number;
  readonly appear: boolean;
  readonly visible: boolean;
  readonly unmountOnExit: boolean;
};

/**
 * Checks whether `targetKey` appears in `entries` starting at `idx`.
 */
export function hasKeyFrom(entries: readonly ChildEntry[], targetKey: number, idx: number): boolean {
  //@ verify
  //@ requires 0 <= idx && idx <= entries.length
  //@ decreases entries.length - idx
  if (idx >= entries.length) {
    return false;
  }
  return entries[idx].key === targetKey || hasKeyFrom(entries, targetKey, idx + 1);
}

/**
 * Checks whether `targetKey` appears anywhere in `entries`.
 */
export function hasKey(entries: readonly ChildEntry[], targetKey: number): boolean {
  //@ verify
  return hasKeyFrom(entries, targetKey, 0);
}

/**
 * Inserts `entry` immediately before the first occurrence of `anchorKey` in `rows` (from `idx`),
 * or appends `entry` at the end if `anchorKey` is not found.
 */
export function insertBeforeKeyFrom(
  rows: readonly ChildEntry[],
  anchorKey: number,
  entry: ChildEntry,
  idx: number,
): ChildEntry[] {
  //@ verify
  //@ requires 0 <= idx && idx <= rows.length
  //@ decreases rows.length - idx
  if (idx >= rows.length) {
    return [entry];
  }
  if (rows[idx].key === anchorKey) {
    return [entry].concat(rows.slice(idx));
  }
  return [rows[idx]].concat(insertBeforeKeyFrom(rows, anchorKey, entry, idx + 1));
}

/**
 * Right-fold implementation of `mergeChildMappings`:
 * starts from `next` and folds `prev` from right to left, skipping shared keys
 * and inserting each previous-only entry immediately before its immediate successor
 * in `prev` (or appending it at the end when it has no successor).
 */
export function mergeChildMappingsFrom(
  prev: readonly ChildEntry[],
  next: readonly ChildEntry[],
  idx: number,
): ChildEntry[] {
  //@ verify
  //@ requires 0 <= idx && idx <= prev.length
  //@ decreases prev.length - idx
  if (idx >= prev.length) {
    return next.map(row => row);
  }
  const rest = mergeChildMappingsFrom(prev, next, idx + 1);
  const entry = prev[idx];
  if (hasKey(next, entry.key)) {
    return rest;
  }
  if (idx + 1 >= prev.length) {
    return rest.concat([entry]);
  }
  return insertBeforeKeyFrom(rest, prev[idx + 1].key, entry, 0);
}

/**
 * Pure kernel for `mergeChildMappings(prevMapping, nextMapping)`.
 */
export function mergeChildMappingsKernel(prev: readonly ChildEntry[], next: readonly ChildEntry[]): ChildEntry[] {
  //@ verify
  return mergeChildMappingsFrom(prev, next, 0);
}

/**
 * Pure 3-way transition classifier for a single merged entry in `getNextChildMapping`:
 * - shared (`inPrev && inNext`): preserve `next`'s entry verbatim
 * - entering (`!inPrev && inNext`): force `appear: true, visible: true`
 * - exiting (`inPrev && !inNext`): force `visible: false`
 */
export function classifyNextChild(
  prev: readonly ChildEntry[],
  next: readonly ChildEntry[],
  entry: ChildEntry,
): ChildEntry {
  //@ verify
  const inPrev = hasKey(prev, entry.key);
  const inNext = hasKey(next, entry.key);
  if (inNext) {
    if (inPrev) {
      return entry;
    }
    return {
      key: entry.key,
      elementId: entry.elementId,
      appear: true,
      visible: true,
      unmountOnExit: entry.unmountOnExit,
    };
  }
  return {
    key: entry.key,
    elementId: entry.elementId,
    appear: entry.appear,
    visible: false,
    unmountOnExit: entry.unmountOnExit,
  };
}

/**
 * Pure kernel for `getNextChildMapping(prevChildMapping, nextChildMapping)`.
 */
export function getNextChildMappingKernel(prev: readonly ChildEntry[], next: readonly ChildEntry[]): ChildEntry[] {
  //@ verify
  const merged = mergeChildMappingsKernel(prev, next);
  return merged.map(entry => classifyNextChild(prev, next, entry));
}

/**
 * Models deleting a finished exiting child key from `PresenceGroup` state (`delete childMapping[childKey]`).
 */
export function removeKeyFrom(entries: readonly ChildEntry[], targetKey: number, idx: number): ChildEntry[] {
  //@ verify
  //@ requires 0 <= idx && idx <= entries.length
  //@ decreases entries.length - idx
  if (idx >= entries.length) {
    return [];
  }
  const rest = removeKeyFrom(entries, targetKey, idx + 1);
  if (entries[idx].key === targetKey) {
    return rest;
  }
  return [entries[idx]].concat(rest);
}

/**
 * Removes all entries matching `targetKey` while preserving relative order of all other entries.
 */
export function removeKeyKernel(entries: readonly ChildEntry[], targetKey: number): ChildEntry[] {
  //@ verify
  return removeKeyFrom(entries, targetKey, 0);
}
