import {
  createMotionComponent,
  createPresenceComponent,
  type MotionComponent,
  type MotionParam,
  type PresenceComponentOptions,
  type PresenceMotionFn,
} from '@fluentui/react-motion';
import { resolveChoreography } from './choreography';
import type {
  ChoreographyMotion,
  ChoreographyMotionFn,
  CreateChoreographyOptions,
  CreateChoreographyPresenceOptions,
  PresenceChoreographyMotion,
  PresenceChoreographyMotionFn,
} from './types';

/**
 * Creates a one-way motion component from a choreography POJO (`AtomMotion`, `MotionLayer`, `StaggerMotion`,
 * or an array combining them) or a dynamic function returning one.
 *
 * All targeted elements are animated under a single `AnimationHandle`, providing unified `onMotionStart`,
 * `onMotionFinish`, `onMotionCancel`, `imperativeRef`, and `replayKey` behavior without nested motion components.
 * Note that `replayKey` replays the mounted handle's existing target bindings; remount the component or use a
 * presence transition when matched descendants are added or removed.
 */
export function createChoreographyComponent<MotionParams extends Record<string, MotionParam> = {}>(
  value: ChoreographyMotion | ChoreographyMotionFn<MotionParams>,
  options?: CreateChoreographyOptions,
): MotionComponent<MotionParams> {
  return createMotionComponent<MotionParams>(params => {
    const choreography = typeof value === 'function' ? value(params) : value;
    const resolveOptions =
      options?.resolveTarget !== undefined
        ? { rootElement: params.element, resolveTarget: options.resolveTarget }
        : { rootElement: params.element };
    return resolveChoreography(choreography, resolveOptions);
  });
}

/**
 * Creates a bidirectional presence motion component (with `.In` and `.Out` directional variants) from a
 * `PresenceChoreographyMotion` POJO (`{ enter, exit }`) or a dynamic function returning one.
 *
 * Each edge can mix root-element atoms, targeted `MotionLayer`s, and `StaggerMotion` groups in a single definition.
 */
export function createChoreographyPresenceComponent<
  MotionParams extends Record<string, MotionParam> = {},
  const PoseProps extends
    | NonNullable<PresenceComponentOptions<NoInfer<MotionParams>>['poseProps']>
    | readonly [] = readonly [],
>(
  value: PresenceChoreographyMotion | PresenceChoreographyMotionFn<MotionParams>,
  options: CreateChoreographyPresenceOptions<MotionParams, PoseProps>,
): ReturnType<typeof createPresenceComponent<MotionParams, PoseProps>>;
/**
 * Creates a bidirectional presence motion component (with `.In` and `.Out` directional variants) from a
 * `PresenceChoreographyMotion` POJO (`{ enter, exit }`) or a dynamic function returning one.
 */
export function createChoreographyPresenceComponent<
  MotionParams extends Record<string, MotionParam> = {},
  Options extends CreateChoreographyOptions = CreateChoreographyOptions,
>(
  value: PresenceChoreographyMotion | PresenceChoreographyMotionFn<MotionParams>,
  options?: Options &
    ([Options extends unknown ? ('poseProps' extends keyof Options ? true : never) : never] extends [never]
      ? unknown
      : never),
): ReturnType<typeof createPresenceComponent<MotionParams>>;
export function createChoreographyPresenceComponent<
  MotionParams extends Record<string, MotionParam> = {},
  const PoseProps extends
    | NonNullable<PresenceComponentOptions<NoInfer<MotionParams>>['poseProps']>
    | readonly [] = readonly [],
>(
  value: PresenceChoreographyMotion | PresenceChoreographyMotionFn<MotionParams>,
  options?: CreateChoreographyOptions & { poseProps?: unknown },
): ReturnType<typeof createPresenceComponent<MotionParams, PoseProps>> {
  const presenceFn = (params: { element: HTMLElement } & MotionParams) => {
    const choreography = typeof value === 'function' ? value(params) : value;
    const resolveOptions =
      options?.resolveTarget !== undefined
        ? { rootElement: params.element, resolveTarget: options.resolveTarget }
        : { rootElement: params.element };

    return {
      enter: resolveChoreography(choreography.enter, resolveOptions),
      exit: resolveChoreography(choreography.exit, resolveOptions),
    };
  };

  if (options?.poseProps !== undefined) {
    return (
      createPresenceComponent as (
        value: PresenceMotionFn<MotionParams>,
        options: PresenceComponentOptions<MotionParams, PoseProps>,
      ) => ReturnType<typeof createPresenceComponent<MotionParams, PoseProps>>
    )(presenceFn, {
      poseProps: options.poseProps,
    } as PresenceComponentOptions<MotionParams, PoseProps>);
  }

  return createPresenceComponent<MotionParams>(presenceFn) as ReturnType<
    typeof createPresenceComponent<MotionParams, PoseProps>
  >;
}
