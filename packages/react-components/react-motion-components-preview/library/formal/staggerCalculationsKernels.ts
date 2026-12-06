//@ backend dafny

export interface StaggerVisibilityResult {
  readonly itemsVisibility: boolean[];
  readonly totalDuration: number; //@ type real
}

export function getStaggerTotalDurationKernel(itemCount: number, itemDelay: number, itemDuration: number): number {
  //@ type itemDelay real
  //@ type itemDuration real
  //@ type \result real
  if (itemCount <= 0) {
    return 0.0;
  }
  const clampedDuration = Math.max(0.0, itemDuration);
  if (itemCount === 1) {
    return clampedDuration;
  }
  const clampedDelay = Math.max(0.0, itemDelay);
  return clampedDelay * (itemCount - 1) + clampedDuration;
}

export function computeCompletedStepsKernel(
  itemCount: number,
  elapsed: number,
  itemDelay: number,
  totalDuration: number,
  isExit: boolean,
): number {
  //@ type elapsed real
  //@ type itemDelay real
  //@ type totalDuration real
  //@ requires itemCount > 0
  const safeElapsed = Math.max(0.0, elapsed);
  if (itemDelay <= 0.0 || safeElapsed >= totalDuration) {
    return itemCount;
  }
  if (safeElapsed === 0.0) {
    return isExit ? 0 : 1;
  }
  const stepsFromElapsedTime = Math.floor(safeElapsed / itemDelay) + 1;
  return Math.max(0, Math.min(itemCount, stepsFromElapsedTime));
}

export function isStaggerItemVisibleAtStep(
  itemCount: number,
  completedSteps: number,
  idx: number,
  isExit: boolean,
  reversed: boolean,
): boolean {
  const fromStart = idx < completedSteps;
  const fromEnd = idx >= itemCount - completedSteps;
  const itemVisible = reversed ? fromEnd : fromStart;
  return isExit ? !itemVisible : itemVisible;
}

export function buildStaggerVisibilityArrayFrom(
  itemCount: number,
  completedSteps: number,
  isExit: boolean,
  reversed: boolean,
  idx: number,
): boolean[] {
  //@ requires 0 <= idx && idx <= itemCount
  //@ decreases itemCount - idx
  if (idx >= itemCount) {
    return [];
  }
  const head = isStaggerItemVisibleAtStep(itemCount, completedSteps, idx, isExit, reversed);
  const tail = buildStaggerVisibilityArrayFrom(itemCount, completedSteps, isExit, reversed, idx + 1);
  return [head, ...tail];
}

export function staggerItemsVisibilityAtTimeKernel(
  itemCount: number,
  elapsed: number,
  itemDelay: number,
  itemDuration: number,
  isExit: boolean,
  reversed: boolean,
): StaggerVisibilityResult {
  //@ type elapsed real
  //@ type itemDelay real
  //@ type itemDuration real
  if (itemCount <= 0) {
    return { itemsVisibility: [], totalDuration: 0.0 };
  }
  const totalDuration = getStaggerTotalDurationKernel(itemCount, itemDelay, itemDuration);
  const completedSteps = computeCompletedStepsKernel(itemCount, elapsed, itemDelay, totalDuration, isExit);
  const itemsVisibility = buildStaggerVisibilityArrayFrom(itemCount, completedSteps, isExit, reversed, 0);
  return { itemsVisibility, totalDuration };
}
