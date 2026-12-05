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

  it('reproduces the formally proven upstream edge-case findings on production stagger-calculations', () => {
    // Finding 1 (SingleExitingZeroDurationAnomaly):
    // When itemCount === 1, itemDelay > 0, itemDuration === 0, and direction === 'exit',
    // totalDuration is 0 while elapsed === 0 returns [true]. In useStaggerItemsVisibility,
    // `elapsed < result.totalDuration` (0 < 0) is false on frame 0, so onMotionFinish runs
    // without scheduling another frame and the single exiting item remains visible.
    const exitZero = staggerItemsVisibilityAtTime({
      itemCount: 1,
      elapsed: 0,
      itemDelay: 100,
      itemDuration: 0,
      direction: 'exit',
    });
    expect(exitZero).toEqual({ itemsVisibility: [true], totalDuration: 0 });
    expect(exitZero).toEqual(staggerItemsVisibilityAtTimeKernel(1, 0, 100, 0, true, false));

    // Finding 2 (NegativeDelayReducesTotalDurationBelowItemDuration):
    // When itemCount >= 2, itemDelay < 0, and itemDuration > 0, getStaggerTotalDuration
    // subtracts |itemDelay| * (itemCount - 1) from itemDuration even though negative itemDelay
    // triggers all items immediately at t = 0.
    const negDelayDuration = getStaggerTotalDuration({
      itemCount: 3,
      itemDelay: -50,
      itemDuration: 200,
    });
    expect(negDelayDuration).toBe(100);
    expect(negDelayDuration).toBeLessThan(200);
    expect(negDelayDuration).toBe(getStaggerTotalDurationKernel(3, -50, 200));
  });
});
