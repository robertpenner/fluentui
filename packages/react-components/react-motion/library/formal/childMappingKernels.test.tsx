import { act, render } from '@testing-library/react';
import * as React from 'react';
import type { JSXElement } from '@fluentui/react-utilities';

import { PresenceGroup } from '../src/components/PresenceGroup';
import { PresenceGroupChildContext } from '../src/contexts/PresenceGroupChildContext';
import type { PresenceGroupChildContextValue } from '../src/contexts/PresenceGroupChildContext';
import { getChildMapping } from '../src/utils/groups/getChildMapping';
import { getNextChildMapping } from '../src/utils/groups/getNextChildMapping';
import { mergeChildMappings } from '../src/utils/groups/mergeChildMappings';
import type { PresenceGroupChildMapping } from '../src/utils/groups/types';
import { getNextChildMappingKernel, mergeChildMappingsKernel, removeKeyKernel } from './childMappingKernels';
import type { ChildEntry } from './childMappingKernels';

type RowSpec = {
  key: string;
  elementId: number;
  appear: boolean;
  visible: boolean;
  unmountOnExit: boolean;
};

type EncodedUniverse = {
  keyToInt: Map<string, number>;
  intToKey: Map<number, string>;
  elementToId: Map<JSXElement, number>;
  idToElement: Map<number, JSXElement>;
};

function createUniverse(): EncodedUniverse {
  return {
    keyToInt: new Map(),
    intToKey: new Map(),
    elementToId: new Map(),
    idToElement: new Map(),
  };
}

function internKey(universe: EncodedUniverse, key: string): number {
  const existing = universe.keyToInt.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const nextId = universe.keyToInt.size + 1;
  universe.keyToInt.set(key, nextId);
  universe.intToKey.set(nextId, key);
  return nextId;
}

function internElement(universe: EncodedUniverse, element: JSXElement): number {
  const existing = universe.elementToId.get(element);
  if (existing !== undefined) {
    return existing;
  }
  const nextId = universe.elementToId.size + 1;
  universe.elementToId.set(element, nextId);
  universe.idToElement.set(nextId, element);
  return nextId;
}

function encodeMapping(universe: EncodedUniverse, mapping: PresenceGroupChildMapping): ChildEntry[] {
  return Object.entries(mapping).map(([key, item]) => ({
    key: internKey(universe, key),
    elementId: internElement(universe, item.element),
    appear: item.appear,
    visible: item.visible,
    unmountOnExit: item.unmountOnExit,
  }));
}

function decodeEntries(universe: EncodedUniverse, entries: readonly ChildEntry[]): PresenceGroupChildMapping {
  const result: PresenceGroupChildMapping = {};
  for (const entry of entries) {
    const key = universe.intToKey.get(entry.key);
    const element = universe.idToElement.get(entry.elementId);
    if (key === undefined || element === undefined) {
      throw new Error(`Uninterned entry key=${entry.key} elementId=${entry.elementId}`);
    }
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      throw new Error(`Duplicate key in kernel sequence: ${key}`);
    }
    result[key] = {
      element,
      appear: entry.appear,
      visible: entry.visible,
      unmountOnExit: entry.unmountOnExit,
    };
  }
  return result;
}

function expectMappingMatchesKernel(
  universe: EncodedUniverse,
  prod: PresenceGroupChildMapping,
  kernelEntries: readonly ChildEntry[],
): void {
  // Compare ordered encoded sequences directly first so duplicate keys or ordering mismatches cannot be masked.
  expect(encodeMapping(universe, prod)).toEqual(kernelEntries);
  expectMappingsIdentical(prod, decodeEntries(universe, kernelEntries));
}

function makeMapping(rows: readonly RowSpec[]): PresenceGroupChildMapping {
  const mapping: PresenceGroupChildMapping = {};
  for (const row of rows) {
    mapping[row.key] = {
      element: <div data-id={row.elementId}>{row.key}</div>,
      appear: row.appear,
      visible: row.visible,
      unmountOnExit: row.unmountOnExit,
    };
  }
  return mapping;
}

function expectMappingsIdentical(actual: PresenceGroupChildMapping, expected: PresenceGroupChildMapping): void {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  expect(actualKeys).toEqual(expectedKeys);
  for (const key of expectedKeys) {
    expect(actual[key].element).toBe(expected[key].element);
    expect(actual[key].appear).toBe(expected[key].appear);
    expect(actual[key].visible).toBe(expected[key].visible);
    expect(actual[key].unmountOnExit).toBe(expected[key].unmountOnExit);
  }
}

function generateOrderedSubsets(keys: readonly string[]): string[][] {
  const results: string[][] = [[]];
  function visit(current: string[], remaining: string[]): void {
    for (let i = 0; i < remaining.length; i++) {
      const next = [...current, remaining[i]];
      results.push(next);
      visit(next, [...remaining.slice(0, i), ...remaining.slice(i + 1)]);
    }
  }
  visit([], [...keys]);
  return results;
}

describe('childMappingKernels differential correspondence', () => {
  it('matches production mergeChildMappings and getNextChildMapping across all ordered subsets of 3 React-prefixed keys', () => {
    const keyLists = generateOrderedSubsets(['.$a', '.$b', '.$c']);

    for (const prevKeys of keyLists) {
      for (const nextKeys of keyLists) {
        const prev = makeMapping(
          prevKeys.map((key, idx) => ({
            key,
            elementId: 100 + idx,
            appear: idx % 2 === 1,
            visible: idx % 3 !== 0,
            unmountOnExit: idx % 2 === 0,
          })),
        );
        const next = makeMapping(
          nextKeys.map((key, idx) => ({
            key,
            elementId: 200 + idx,
            appear: false,
            visible: true,
            unmountOnExit: idx % 2 === 1,
          })),
        );

        const universe = createUniverse();
        const prevEntries = encodeMapping(universe, prev);
        const nextEntries = encodeMapping(universe, next);

        const prodMerged = mergeChildMappings(prev, next);
        const kernelMergedEntries = mergeChildMappingsKernel(prevEntries, nextEntries);
        expectMappingMatchesKernel(universe, prodMerged, kernelMergedEntries);

        const prodNext = getNextChildMapping(prev, next);
        const kernelNextEntries = getNextChildMappingKernel(prevEntries, nextEntries);
        expectMappingMatchesKernel(universe, prodNext, kernelNextEntries);
      }
    }
  });

  it('matches production getNextChildMapping on non-canonical next rows (visible=false or appear=true)', () => {
    const prev = makeMapping([
      { key: '.$a', elementId: 1, appear: true, visible: false, unmountOnExit: true },
      { key: '.$b', elementId: 2, appear: false, visible: true, unmountOnExit: false },
    ]);
    const next = makeMapping([
      // Shared key with non-canonical flags must be preserved verbatim from `next`.
      { key: '.$a', elementId: 11, appear: true, visible: false, unmountOnExit: false },
      // Entering key with non-canonical flags must still be overridden to appear=true, visible=true.
      { key: '.$c', elementId: 13, appear: false, visible: false, unmountOnExit: true },
    ]);

    const universe = createUniverse();
    const prodNext = getNextChildMapping(prev, next);
    const kernelNext = getNextChildMappingKernel(encodeMapping(universe, prev), encodeMapping(universe, next));
    expectMappingMatchesKernel(universe, prodNext, kernelNext);
    expect(prodNext['.$a']).toMatchObject({ appear: true, visible: false, unmountOnExit: false });
    expect(prodNext['.$b']).toMatchObject({ appear: false, visible: false, unmountOnExit: false });
    expect(prodNext['.$c']).toMatchObject({ appear: true, visible: true, unmountOnExit: true });
  });

  it('matches production ordering on reordered anchors and trailing unanchored suffixes', () => {
    const prev = makeMapping([
      { key: '.$a', elementId: 1, appear: false, visible: true, unmountOnExit: true },
      { key: '.$b', elementId: 2, appear: false, visible: true, unmountOnExit: true },
      { key: '.$c', elementId: 3, appear: false, visible: true, unmountOnExit: true },
      { key: '.$d', elementId: 4, appear: false, visible: true, unmountOnExit: true },
      { key: '.$e', elementId: 5, appear: false, visible: true, unmountOnExit: true },
      { key: '.$f', elementId: 6, appear: false, visible: true, unmountOnExit: true },
    ]);
    const next = makeMapping([
      { key: '.$e', elementId: 15, appear: false, visible: true, unmountOnExit: true },
      { key: '.$c', elementId: 13, appear: false, visible: true, unmountOnExit: true },
      { key: '.$a', elementId: 11, appear: false, visible: true, unmountOnExit: true },
    ]);

    const universe = createUniverse();
    const prodMerged = mergeChildMappings(prev, next);
    const kernelMerged = decodeEntries(
      universe,
      mergeChildMappingsKernel(encodeMapping(universe, prev), encodeMapping(universe, next)),
    );

    expect(Object.keys(prodMerged)).toEqual(['.$d', '.$e', '.$b', '.$c', '.$a', '.$f']);
    expectMappingsIdentical(prodMerged, kernelMerged);
  });

  it('matches production 2-step stabilization and re-entry before vs after pruning', () => {
    const prev = getChildMapping([<div key="a">a</div>, <div key="b">b</div>]);
    const nextWithoutB = getChildMapping([<div key="a">a</div>]);
    const nextWithB = getChildMapping([<div key="a">a</div>, <div key="b">b2</div>]);

    const universe = createUniverse();
    const prevEntries = encodeMapping(universe, prev);
    const nextWithoutBEntries = encodeMapping(universe, nextWithoutB);
    const nextWithBEntries = encodeMapping(universe, nextWithB);

    // 2-step stabilization when key b enters from nextWithoutB -> nextWithB
    const prodT1 = getNextChildMapping(nextWithoutB, nextWithB);
    const prodT2 = getNextChildMapping(prodT1, nextWithB);
    const prodT3 = getNextChildMapping(prodT2, nextWithB);

    const kernelT1 = getNextChildMappingKernel(nextWithoutBEntries, nextWithBEntries);
    const kernelT2 = getNextChildMappingKernel(kernelT1, nextWithBEntries);
    const kernelT3 = getNextChildMappingKernel(kernelT2, nextWithBEntries);

    expect(prodT1['.$b'].appear).toBe(true);
    expect(prodT2['.$b'].appear).toBe(false);
    expectMappingsIdentical(prodT1, decodeEntries(universe, kernelT1));
    expectMappingsIdentical(prodT2, decodeEntries(universe, kernelT2));
    expectMappingsIdentical(prodT3, decodeEntries(universe, kernelT3));
    expectMappingsIdentical(prodT3, prodT2);

    // Re-entry before pruning (appear: false) vs after pruning (appear: true)
    const prodExiting = getNextChildMapping(prev, nextWithoutB);
    const prodBeforePrune = getNextChildMapping(prodExiting, nextWithB);
    const prodPruned: PresenceGroupChildMapping = { ...prodExiting };
    delete prodPruned['.$b'];
    const prodAfterPrune = getNextChildMapping(prodPruned, nextWithB);

    const keyB = internKey(universe, '.$b');
    const kernelExiting = getNextChildMappingKernel(prevEntries, nextWithoutBEntries);
    const kernelBeforePrune = getNextChildMappingKernel(kernelExiting, nextWithBEntries);
    const kernelPruned = removeKeyKernel(kernelExiting, keyB);
    const kernelAfterPrune = getNextChildMappingKernel(kernelPruned, nextWithBEntries);

    expect(prodBeforePrune['.$b']).toMatchObject({ visible: true, appear: false });
    expect(prodAfterPrune['.$b']).toMatchObject({ visible: true, appear: true });
    expectMappingsIdentical(prodBeforePrune, decodeEntries(universe, kernelBeforePrune));
    expectMappingsIdentical(prodAfterPrune, decodeEntries(universe, kernelAfterPrune));
  });

  it('matches production via getChildMapping even for numeric and Object.prototype-named React keys', () => {
    const prev = getChildMapping([<div key="2">two</div>, <div key="1">one</div>, <div key="toString">proto</div>]);
    const next = getChildMapping([<div key="toString">proto-next</div>, <div key="1">one-next</div>]);

    expect(Object.keys(prev)).toEqual(['.$2', '.$1', '.$toString']);

    const universe = createUniverse();
    const prodNext = getNextChildMapping(prev, next);
    const kernelNext = decodeEntries(
      universe,
      getNextChildMappingKernel(encodeMapping(universe, prev), encodeMapping(universe, next)),
    );

    expect(Object.keys(prodNext)).toEqual(['.$toString', '.$2', '.$1']);
    expectMappingsIdentical(prodNext, kernelNext);
  });
});

describe('proof boundary and PresenceGroup shell findings', () => {
  it('documents that raw mergeChildMappings throws on unprefixed Object.prototype keys', () => {
    const row = {
      element: <div>proto</div>,
      appear: false,
      visible: true,
      unmountOnExit: true,
    };

    // nextKeysPending is a plain `{}` inheriting Object.prototype, so `nextKeysPending['toString']`
    // is a truthy function and `for (const pendingNextKey of nextKeysPending[nextKey])` throws.
    expect(() => mergeChildMappings({}, { toString: row })).toThrow(TypeError);
  });

  it('documents that raw mergeChildMappings reorders unprefixed array-index keys by ascending integer order (diverging from sequence kernel)', () => {
    const prev = makeMapping([{ key: '1', elementId: 1, appear: false, visible: true, unmountOnExit: true }]);
    const next = makeMapping([{ key: '2', elementId: 2, appear: false, visible: true, unmountOnExit: true }]);

    const universe = createUniverse();
    const kernelMerged = mergeChildMappingsKernel(encodeMapping(universe, prev), encodeMapping(universe, next));
    const kernelKeyOrder = kernelMerged.map(entry => universe.intToKey.get(entry.key));

    // Sequence model concatenates disjoint next + prev -> ['2', '1'], while JS ordinary object
    // enumeration orders integer indices ('1', '2') numerically -> ['1', '2'].
    expect(kernelKeyOrder).toEqual(['2', '1']);
    expect(Object.keys(mergeChildMappings(prev, next))).toEqual(['1', '2']);
  });

  it('documents the PresenceGroup stale handleExit callback race across remove -> re-add -> remove', () => {
    const exitCallbacks: Array<() => void> = [];
    const seenStates: Array<{ visible: boolean; appear: boolean }> = [];

    const ControlledItem: React.FC<{ id: string }> = ({ id }) => {
      const ctx = React.useContext(PresenceGroupChildContext) as PresenceGroupChildContextValue;
      seenStates.push({ visible: ctx.visible, appear: ctx.appear });
      React.useEffect(() => {
        if (!ctx.visible) {
          exitCallbacks.push(ctx.onExit);
        }
      }, [ctx.visible, ctx.onExit]);
      return <div data-testid={`item-${id}`}>{id}</div>;
    };

    const { queryByTestId, rerender } = render(
      <PresenceGroup>
        <ControlledItem key="a" id="a" />
      </PresenceGroup>,
    );
    expect(queryByTestId('item-a')).toBeInTheDocument();

    // 1. Remove "a": starts exit #1 and records exitCallbacks[0].
    rerender(<PresenceGroup>{[]}</PresenceGroup>);
    expect(queryByTestId('item-a')).toBeInTheDocument();
    expect(exitCallbacks).toHaveLength(1);
    const staleFirstExit = exitCallbacks[0];

    // 2. Re-add "a" before exit #1 finishes.
    rerender(
      <PresenceGroup>
        <ControlledItem key="a" id="a" />
      </PresenceGroup>,
    );
    expect(queryByTestId('item-a')).toBeInTheDocument();
    expect(seenStates[seenStates.length - 1]).toEqual({ visible: true, appear: false });

    // 3. Remove "a" again: starts exit #2 (exitCallbacks[1] has not fired).
    rerender(<PresenceGroup>{[]}</PresenceGroup>);
    expect(queryByTestId('item-a')).toBeInTheDocument();
    expect(exitCallbacks).toHaveLength(2);

    // 4. Stale callback from exit #1 fires: PresenceGroup only checks `childKey in currentChildMapping`
    // and deletes "a" immediately, cutting off exit #2 before exitCallbacks[1] runs.
    act(() => {
      staleFirstExit();
    });
    expect(queryByTestId('item-a')).not.toBeInTheDocument();
  });
});
