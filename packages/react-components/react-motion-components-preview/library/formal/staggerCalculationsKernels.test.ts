import {
  getStaggerTotalDuration,
  staggerItemsVisibilityAtTime,
} from '../src/choreography/Stagger/utils/stagger-calculations';
import { getStaggerTotalDurationKernel, staggerItemsVisibilityAtTimeKernel } from './staggerCalculationsKernels';

describe('staggerCalculationsKernels formal correspondence', () => {
  it('matches getStaggerTotalDuration across negative, zero, single, fractional, and multi-item inputs', () => {
    const itemCounts = [-2, 0, 1, 2, 3, 5];
    const itemDelays = [-50, 0, 33.5, 100];
    const itemDurations = [-10, 0, 150.5, 200];

    for (const itemCount of itemCounts) {
      for (const itemDelay of itemDelays) {
        for (const itemDuration of itemDurations) {
          const prod = getStaggerTotalDuration({ itemCount, itemDelay, itemDuration });
          const kernel = getStaggerTotalDurationKernel(itemCount, itemDelay, itemDuration);
          expect(prod).toBe(kernel);
        }
      }
    }
  });

  it('matches staggerItemsVisibilityAtTime across enter/exit, forward/reversed, fractional elapsed, and boundary inputs', () => {
    const itemCounts = [-1, 0, 1, 2, 4];
    const itemDelays = [-50, 0, 33.5, 100];
    const itemDurations = [-10, 0, 200];
    const elapsedValues = [-150, -0.5, 0, 0.5, 33.5, 99.9, 100, 200, 600];
    const directions = ['enter', 'exit'] as const;
    const reversedValues = [false, true];

    for (const itemCount of itemCounts) {
      for (const itemDelay of itemDelays) {
        for (const itemDuration of itemDurations) {
          for (const elapsed of elapsedValues) {
            for (const direction of directions) {
              for (const reversed of reversedValues) {
                const prod = staggerItemsVisibilityAtTime({
                  itemCount,
                  elapsed,
                  itemDelay,
                  itemDuration,
                  direction,
                  reversed,
                });
                const kernel = staggerItemsVisibilityAtTimeKernel(
                  itemCount,
                  elapsed,
                  itemDelay,
                  itemDuration,
                  direction === 'exit',
                  reversed,
                );
                expect(prod).toEqual(kernel);
              }
            }
          }
        }
      }
    }
  });

  it('verifies the fixed stagger edge-case properties on production stagger-calculations', () => {
    // Fixed #77 property 1 (SingleExitingZeroDurationCompletes):
    // When itemCount === 1, itemDelay > 0, itemDuration === 0, and direction === 'exit',
    // totalDuration is 0 and elapsed === 0 completes immediately with [false].
    const exitZero = staggerItemsVisibilityAtTime({
      itemCount: 1,
      elapsed: 0,
      itemDelay: 100,
      itemDuration: 0,
      direction: 'exit',
    });
    expect(exitZero).toEqual({ itemsVisibility: [false], totalDuration: 0 });
    expect(exitZero).toEqual(staggerItemsVisibilityAtTimeKernel(1, 0, 100, 0, true, false));

    // Fixed #77 property 2 (NegativeDelayPreservesItemDuration):
    // When itemCount >= 1, itemDelay <= 0, and itemDuration >= 0, clamping itemDelay to 0
    // preserves itemDuration rather than subtracting |itemDelay| * (itemCount - 1).
    const negDelayDuration = getStaggerTotalDuration({
      itemCount: 3,
      itemDelay: -50,
      itemDuration: 200,
    });
    expect(negDelayDuration).toBe(200);
    expect(negDelayDuration).toBe(getStaggerTotalDurationKernel(3, -50, 200));

    // Fixed #77 property 3 (CompletionAtTotalDuration under binary64 division rounding):
    // Even though `0.7 * 3 / 0.7 === 2.9999999999999996` in binary64, the explicit
    // `safeElapsed >= totalDuration` guard completes all items at elapsed === totalDuration.
    const total = getStaggerTotalDuration({ itemCount: 4, itemDelay: 0.7, itemDuration: 0 });
    expect(total).toBe(0.7 * 3);
    const atTotal = staggerItemsVisibilityAtTime({
      itemCount: 4,
      elapsed: total,
      itemDelay: 0.7,
      itemDuration: 0,
      direction: 'enter',
    });
    expect(atTotal.itemsVisibility).toEqual([true, true, true, true]);
    expect(atTotal).toEqual(staggerItemsVisibilityAtTimeKernel(4, total, 0.7, 0, false, false));
  });

  it('documents integer-count and finite-real proof boundaries in JavaScript', () => {
    // 1. Fractional itemCount outside the Dafny `int` domain:
    // Production floors `itemCount` to 1, whereas the recursive kernel expects an integer `itemCount`.
    expect(
      staggerItemsVisibilityAtTime({
        itemCount: 1.5,
        elapsed: 0,
        itemDelay: 100,
        itemDuration: 200,
        direction: 'enter',
      }).itemsVisibility,
    ).toHaveLength(1);
    expect(staggerItemsVisibilityAtTimeKernel(1.5, 0, 100, 200, false, false).itemsVisibility).toHaveLength(2);

    // 2. Non-finite inputs outside the Dafny `real` domain:
    // Production normalizes NaN/Infinity timings to 0 and rejects non-finite itemCount.
    expect(
      staggerItemsVisibilityAtTime({
        itemCount: 1,
        elapsed: 50,
        itemDelay: Number.NaN,
        itemDuration: 200,
        direction: 'enter',
      }),
    ).toEqual({ itemsVisibility: [true], totalDuration: 200 });
  });
});
