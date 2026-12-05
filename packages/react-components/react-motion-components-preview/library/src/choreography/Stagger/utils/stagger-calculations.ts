import type { StaggerProps } from '../stagger-types';
import { DEFAULT_ITEM_DELAY, DEFAULT_ITEM_DURATION } from './constants';

/**
 * Calculate the total stagger duration — from the moment the stagger begins
 * until the final item's animation completes.
 *
 * Uses the formula:
 *   max(0, itemDelay) * (itemCount - 1) + max(0, itemDuration)
 *
 * @param params.itemCount    Total number of items to stagger
 * @param params.itemDelay    Milliseconds between the start of each item (default: DEFAULT_ITEM_DELAY)
 * @param params.itemDuration Milliseconds each item's animation lasts (default: DEFAULT_ITEM_DURATION)
 * @returns                   Total duration in milliseconds (never negative)
 */
export function getStaggerTotalDuration({
  itemCount,
  itemDelay = DEFAULT_ITEM_DELAY,
  itemDuration = DEFAULT_ITEM_DURATION,
}: {
  itemCount: number;
} & Pick<StaggerProps, 'itemDelay' | 'itemDuration'>): number {
  const count = Math.floor(itemCount);
  if (!(count > 0)) {
    return 0;
  }
  const clampedDuration = Math.max(0, itemDuration);
  if (count === 1) {
    return clampedDuration;
  }
  const clampedDelay = Math.max(0, itemDelay);
  return clampedDelay * (count - 1) + clampedDuration;
}

export interface StaggerItemsVisibilityAtTimeParams
  extends Pick<StaggerProps, 'itemDelay' | 'itemDuration' | 'reversed'> {
  itemCount: number;
  elapsed: number;
  direction?: 'enter' | 'exit';
}

/**
 * Returns visibility flags plus timing metrics for a stagger sequence.
 */
export function staggerItemsVisibilityAtTime({
  itemCount,
  elapsed,
  itemDelay = DEFAULT_ITEM_DELAY,
  itemDuration = DEFAULT_ITEM_DURATION,
  direction = 'enter',
  reversed = false,
}: StaggerItemsVisibilityAtTimeParams): {
  itemsVisibility: boolean[];
  totalDuration: number;
} {
  // Normalize count to match Array.from({ length }) and guard non-positive / NaN counts
  const count = Math.floor(itemCount);
  if (!(count > 0)) {
    return { itemsVisibility: [], totalDuration: 0 };
  }

  const totalDuration = getStaggerTotalDuration({ itemCount: count, itemDelay, itemDuration });

  // Calculate progression through the stagger sequence
  let completedSteps: number;
  if (itemDelay <= 0 || elapsed >= totalDuration) {
    // When itemDelay is non-positive or elapsed has reached totalDuration (including totalDuration === 0),
    // all steps complete immediately
    completedSteps = count;
  } else {
    // Both enter and exit should start their first item immediately, but handle t=0 differently
    if (elapsed === 0) {
      // At exactly t=0, for enter we want first item visible, for exit we want all items visible
      completedSteps = direction === 'enter' ? 1 : 0;
    } else {
      // After t=0, both directions should progress at the same rate
      const stepsFromElapsedTime = Math.floor(elapsed / itemDelay) + 1;
      completedSteps = Math.max(0, Math.min(count, stepsFromElapsedTime));
    }
  }

  const itemsVisibility = Array.from({ length: count }, (_, idx) => {
    // Calculate based on progression through the sequence (enter pattern)
    const fromStart = idx < completedSteps;
    const fromEnd = idx >= count - completedSteps;

    let itemVisible = reversed ? fromEnd : fromStart;

    // For exit, invert the enter pattern
    if (direction === 'exit') {
      itemVisible = !itemVisible;
    }

    return itemVisible;
  });

  return { itemsVisibility, totalDuration };
}
