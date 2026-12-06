import * as React from 'react';
import { render } from '@testing-library/react';
import type { MotionParam, PresenceMotionFn } from '../src/types';
import { createPresenceComponent } from '../src/factories/createPresenceComponent';
import { createPresenceComponentVariant } from '../src/factories/createPresenceComponentVariant';
import {
  applyCoupledPoseNeutrals,
  applyOutTimingDefaults,
  omitMotionParams,
  type CoupledPoseEntry,
} from '../src/factories/presenceParams';
import {
  applyCoupledPoseNeutralsKernel,
  mergeParamObjects,
  mergeVariantStack,
  normalizeOutTiming,
  omitMotionParamsKernel,
  runDirectionalIn,
  runDirectionalOut,
  type CoupledAxisSpec,
  type ParamCell,
  type TimingSlotMap,
} from './presenceParamsKernels';

type PlainRecord = Record<string, MotionParam | undefined>;

/**
 * Encodes plain JS objects over a shared own-key universe into the three-state `ParamCell[]`
 * model verified in `presenceParamsKernels.ts` and decodes results back for exact comparison.
 */
function createCodec(keys: readonly string[], initialValues: readonly MotionParam[] = []) {
  const valueToId = new Map<MotionParam, number>();
  const idToValue: MotionParam[] = [];
  let negZeroId: number | undefined;

  // Intern `+0` at id 0 so `val(0)` matches the Dafny witness directly, while keeping `-0` distinct via `Object.is`.
  const intern = (value: MotionParam): number => {
    if (Object.is(value, -0)) {
      if (negZeroId !== undefined) {
        return negZeroId;
      }
      negZeroId = idToValue.length;
      idToValue.push(-0);
      return negZeroId;
    }
    const existing = valueToId.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const id = idToValue.length;
    valueToId.set(value, id);
    idToValue.push(value);
    return id;
  };

  intern(0);
  for (const v of initialValues) {
    intern(v);
  }

  const encodeValue = (value: MotionParam | undefined): ParamCell =>
    value === undefined ? { kind: 'undef' } : { kind: 'val', id: intern(value) };

  const encode = (obj: PlainRecord): ParamCell[] =>
    keys.map(key => {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        return { kind: 'absent' };
      }
      return encodeValue(obj[key]);
    });

  const decode = (cells: readonly ParamCell[]): PlainRecord => {
    const out: PlainRecord = {};
    keys.forEach((key, idx) => {
      const cell = cells[idx];
      if (cell.kind === 'undef') {
        out[key] = undefined;
      } else if (cell.kind === 'val') {
        out[key] = idToValue[cell.id];
      }
    });
    return out;
  };

  return { keys, intern, encodeValue, encode, decode };
}

/**
 * Asserts identical own-key presence and exact `Object.is` values on a projected key subset
 * (used when component shells add unrelated keys such as `element`).
 */
function expectOwnEntriesEqual(actual: PlainRecord, expected: PlainRecord, keys: readonly string[]) {
  for (const key of keys) {
    const actualHas = Object.prototype.hasOwnProperty.call(actual, key);
    const expectedHas = Object.prototype.hasOwnProperty.call(expected, key);
    expect([key, actualHas]).toEqual([key, expectedHas]);
    if (actualHas && expectedHas) {
      expect(Object.is(actual[key], expected[key])).toBe(true);
    }
  }
}

/**
 * Asserts that `actual` and `expected` have the exact same full set of own enumerable keys
 * and `Object.is`-equal values (catching unexpected extra own keys from direct helpers).
 */
function expectAllOwnEntriesEqual(actual: Record<PropertyKey, unknown>, expected: PlainRecord) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  expect(actualKeys).toEqual(expectedKeys);
  for (const key of expectedKeys) {
    expect(Object.is(actual[key], expected[key])).toBe(true);
  }
}

describe('presenceParamsKernels formal correspondence', () => {
  describe('normalizeOutTiming vs applyOutTimingDefaults and createPresenceComponent.Out', () => {
    const timingKeys = [
      'duration',
      'exitDuration',
      'easing',
      'exitEasing',
      'delay',
      'exitDelay',
      'opacity',
      'fromX',
      'toX',
    ] as const;

    const slots: TimingSlotMap = {
      durationIdx: 0,
      exitDurationIdx: 1,
      easingIdx: 2,
      exitEasingIdx: 3,
      delayIdx: 4,
      exitDelayIdx: 5,
    };

    const sampleParams: PlainRecord[] = [
      {},
      { duration: 0, delay: 0, easing: '' },
      { duration: -0, delay: -0 },
      { duration: 250, exitDuration: undefined, easing: 'ease-in', exitEasing: undefined, delay: 0 },
      { duration: 250, exitDuration: 0, easing: 'ease-in', exitEasing: 'linear', delay: 50, exitDelay: 0 },
      { duration: undefined, exitDuration: undefined, opacity: 0, fromX: '12px' },
      { exitDuration: 120, exitEasing: 'ease-out', exitDelay: 15, opacity: 1 },
    ];

    it('matches applyOutTimingDefaults for optIn=true and identity for optIn=false (including 0, -0, "", own undefined)', () => {
      const codec = createCodec(timingKeys, ['', 'ease-in', 'ease-out', 'linear', '12px', -0, 1, 15, 50, 120, 250]);

      for (const params of sampleParams) {
        const snapshot = { ...params };
        const encoded = codec.encode(params);

        const optInKernel = codec.decode(normalizeOutTiming(encoded, slots, true));
        const optInProd = applyOutTimingDefaults(params);
        expectAllOwnEntriesEqual(optInProd, optInKernel);
        // Caller object must not be mutated.
        expectAllOwnEntriesEqual(params, snapshot);

        const legacyKernel = codec.decode(normalizeOutTiming(encoded, slots, false));
        expectAllOwnEntriesEqual(params, legacyKernel);
      }

      // Inherited prototype properties are ignored by applyOutTimingDefaults (matching absent cells).
      const inheritedTiming = Object.create({ duration: 999 }) as PlainRecord;
      expectAllOwnEntriesEqual(applyOutTimingDefaults(inheritedTiming), {});
    });

    it('matches nested createPresenceComponentVariant + .Out for opt-in (including poseProps: []) and legacy components', () => {
      type TestParams = {
        duration?: number;
        exitDuration?: number;
        easing?: string;
        exitEasing?: string;
        delay?: number;
        exitDelay?: number;
        opacity?: number;
        fromX?: string;
        toX?: string;
      };

      const v1: TestParams = {
        duration: 400,
        exitDuration: 600,
        easing: 'ease-in',
        exitEasing: 'ease-out',
        delay: 40,
        exitDelay: 80,
      };
      const v2: TestParams = { duration: 300, exitDuration: 500, delay: 20 };

      const runtimeCases: TestParams[] = [
        { duration: 0, delay: 0 },
        { duration: 150, exitDuration: undefined, easing: 'linear' },
        { duration: 150, exitDuration: 0, delay: 10, exitDelay: 0 },
        { opacity: 0 },
      ];

      const codec = createCodec(timingKeys, ['ease-in', 'ease-out', 'linear', 10, 20, 40, 80, 150, 300, 400, 500, 600]);

      for (const mode of ['legacy', 'optInEmptyPoseProps', 'optInWithPoseProps'] as const) {
        const optIn = mode !== 'legacy';

        for (const runtime of runtimeCases) {
          let received: Record<string, unknown> | undefined;
          const motionFn: PresenceMotionFn<TestParams> = params => {
            received = { ...params };
            return { enter: { keyframes: [] }, exit: { keyframes: [] } };
          };

          const Nested =
            mode === 'legacy'
              ? createPresenceComponentVariant(
                  createPresenceComponentVariant(createPresenceComponent(motionFn), v1),
                  v2,
                )
              : mode === 'optInEmptyPoseProps'
              ? createPresenceComponentVariant(
                  createPresenceComponentVariant(createPresenceComponent(motionFn, { poseProps: [] }), v1),
                  v2,
                )
              : createPresenceComponentVariant(
                  createPresenceComponentVariant(
                    createPresenceComponent(motionFn, { poseProps: [{ from: 'fromX', to: 'toX' }] }),
                    v1,
                  ),
                  v2,
                );

          const { unmount } = render(
            <Nested.Out {...runtime}>
              <div />
            </Nested.Out>,
          );
          unmount();

          expect(received).toBeDefined();
          const prodFiltered: PlainRecord = {};
          for (const key of timingKeys) {
            if (Object.prototype.hasOwnProperty.call(received!, key)) {
              prodFiltered[key] = received![key] as MotionParam | undefined;
            }
          }

          const kernelNormalized = normalizeOutTiming(codec.encode(runtime), slots, optIn);
          const kernelMerged = mergeVariantStack([codec.encode(v1), codec.encode(v2)], kernelNormalized);
          expectOwnEntriesEqual(prodFiltered, codec.decode(kernelMerged), timingKeys);
        }
      }
    });
  });

  describe('applyCoupledPoseNeutralsKernel vs applyCoupledPoseNeutrals and variant precedence', () => {
    const poseKeys = [
      'fromX',
      'inX',
      'toX',
      'fromY',
      'inY',
      'toY',
      'fromScaleX',
      'toScaleX',
      'fromScaleY',
      'toScaleY',
      'fromOpacity',
      'toOpacity',
      'duration',
    ] as const;

    const prodGroups: readonly (readonly CoupledPoseEntry[])[] = [
      [
        { from: 'fromX', in: 'inX', to: 'toX', neutral: '0px' },
        { from: 'fromY', in: 'inY', to: 'toY', neutral: '0px' },
      ],
      [
        { from: 'fromScaleX', to: 'toScaleX', neutral: 1 },
        { from: 'fromScaleY', to: 'toScaleY', neutral: 1 },
        // Axis without a neutral value must remain unchanged when omitted.
        { from: 'fromOpacity', to: 'toOpacity' },
      ],
    ];

    it('matches applyCoupledPoseNeutrals across multi-group, multi-axis, partial-in, no-neutral, and falsy-value inputs', () => {
      const codec = createCodec(poseKeys, ['0px', '10px', '-8px', '4px', 1, 0.5, 2, 200]);

      const kernelGroups: CoupledAxisSpec[][] = [
        [
          { fromIdx: 0, inIdx: 1, toIdx: 2, neutral: codec.encodeValue('0px') },
          { fromIdx: 3, inIdx: 4, toIdx: 5, neutral: codec.encodeValue('0px') },
        ],
        [
          { fromIdx: 6, inIdx: -1, toIdx: 7, neutral: codec.encodeValue(1) },
          { fromIdx: 8, inIdx: -1, toIdx: 9, neutral: codec.encodeValue(1) },
          { fromIdx: 10, inIdx: -1, toIdx: 11, neutral: { kind: 'absent' } },
        ],
      ];

      const cases: PlainRecord[] = [
        {},
        { fromX: '10px', duration: 200 },
        { fromX: '10px', fromY: undefined, toY: '-8px' },
        { inY: '4px', fromScaleX: 0 },
        { toScaleY: 0.5, fromOpacity: 0 },
        { fromX: '10px', fromY: '-8px', toScaleX: 2, toScaleY: 0 },
        { fromX: undefined, fromY: undefined, toScaleX: undefined },
      ];

      for (const params of cases) {
        const snapshot = { ...params };
        const prod = applyCoupledPoseNeutrals(params, prodGroups);
        const kernel = codec.decode(applyCoupledPoseNeutralsKernel(codec.encode(params), kernelGroups));
        expectAllOwnEntriesEqual(prod, kernel);
        // Caller object must not be mutated.
        expectAllOwnEntriesEqual(params, snapshot);
      }

      // Inherited prototype properties do not activate coupled groups (matching absent cells).
      const inheritedPose = Object.create({ fromX: '10px' }) as PlainRecord;
      expectAllOwnEntriesEqual(applyCoupledPoseNeutrals(inheritedPose, prodGroups), {});
    });

    it('matches runtime-neutral-before-variant-merge precedence in createPresenceComponentVariant', () => {
      type PoseParams = {
        fromX?: string;
        inX?: string;
        toX?: string;
        fromY?: string;
        inY?: string;
        toY?: string;
        fromScaleX?: number;
        toScaleX?: number;
        fromScaleY?: number;
        toScaleY?: number;
        fromOpacity?: number;
        toOpacity?: number;
        duration?: number;
      };

      const variantDefaults: PoseParams = {
        fromX: '16px',
        fromY: '24px',
        toX: '-16px',
        toY: '-24px',
        fromScaleX: 0.8,
        fromScaleY: 0.9,
        duration: 250,
      };

      const codec = createCodec(poseKeys, ['0px', '16px', '24px', '-16px', '-24px', '12px', 0.8, 0.9, 1, 250]);
      const kernelGroups: CoupledAxisSpec[][] = [
        [
          { fromIdx: 0, inIdx: 1, toIdx: 2, neutral: codec.encodeValue('0px') },
          { fromIdx: 3, inIdx: 4, toIdx: 5, neutral: codec.encodeValue('0px') },
        ],
        [
          { fromIdx: 6, inIdx: -1, toIdx: 7, neutral: codec.encodeValue(1) },
          { fromIdx: 8, inIdx: -1, toIdx: 9, neutral: codec.encodeValue(1) },
          { fromIdx: 10, inIdx: -1, toIdx: 11, neutral: { kind: 'absent' } },
        ],
      ];

      const runtimeCases: PoseParams[] = [
        { fromX: '12px' },
        { fromScaleX: 0 },
        { duration: 0 },
        // Explicit own `undefined` on an unauthored endpoint masks the variant default (unlike an absent key).
        { fromX: undefined },
      ];

      for (const runtime of runtimeCases) {
        let received: Record<string, unknown> | undefined;
        const motionFn: PresenceMotionFn<PoseParams> = params => {
          received = { ...params };
          return { enter: { keyframes: [] }, exit: { keyframes: [] } };
        };
        const Base = createPresenceComponent(motionFn, {
          poseProps: [
            [
              { from: 'fromX', in: 'inX', to: 'toX', neutral: '0px' },
              { from: 'fromY', in: 'inY', to: 'toY', neutral: '0px' },
            ],
            [
              { from: 'fromScaleX', to: 'toScaleX', neutral: 1 },
              { from: 'fromScaleY', to: 'toScaleY', neutral: 1 },
              { from: 'fromOpacity', to: 'toOpacity' },
            ],
          ],
        });

        const Variant = createPresenceComponentVariant(Base, variantDefaults);
        const { unmount } = render(
          <Variant visible appear {...runtime}>
            <div />
          </Variant>,
        );
        unmount();

        expect(received).toBeDefined();
        const prodFiltered: PlainRecord = {};
        for (const key of poseKeys) {
          if (Object.prototype.hasOwnProperty.call(received!, key)) {
            prodFiltered[key] = received![key] as MotionParam | undefined;
          }
        }

        const filledRuntime = applyCoupledPoseNeutralsKernel(codec.encode(runtime), kernelGroups);
        const merged = mergeParamObjects(codec.encode(variantDefaults), filledRuntime);
        const finalKernel = applyCoupledPoseNeutralsKernel(merged, kernelGroups);
        expectOwnEntriesEqual(prodFiltered, codec.decode(finalKernel), poseKeys);
      }
    });
  });

  describe('directional stripping and end-to-end .In/.Out pipelines', () => {
    const pipelineKeys = [
      'duration',
      'exitDuration',
      'easing',
      'exitEasing',
      'delay',
      'exitDelay',
      'fromOpacity',
      'inOpacity',
      'toOpacity',
      'fromX',
      'inX',
      'toX',
      'fromY',
      'inY',
      'toY',
      'custom',
    ] as const;

    const pipelineSlots: TimingSlotMap = {
      durationIdx: 0,
      exitDurationIdx: 1,
      easingIdx: 2,
      exitEasingIdx: 3,
      delayIdx: 4,
      exitDelayIdx: 5,
    };

    type PipelineParams = {
      duration?: number;
      exitDuration?: number;
      easing?: string;
      exitEasing?: string;
      delay?: number;
      exitDelay?: number;
      fromOpacity?: number;
      inOpacity?: number;
      toOpacity?: number;
      fromX?: string;
      inX?: string;
      toX?: string;
      fromY?: string;
      inY?: string;
      toY?: string;
      custom?: string;
    };

    it('matches omitMotionParams across defined, falsy, undefined, absent, and unmapped keys', () => {
      const codec = createCodec(pipelineKeys, [0, -0, 100, 200, '', 'ease-in', '10px', 'keep']);
      const cases: PlainRecord[] = [
        {},
        { duration: 0, exitDuration: 200, toOpacity: 0, fromOpacity: 100, custom: 'keep' },
        { exitDuration: undefined, inOpacity: undefined, toX: '10px', fromX: '' },
        { duration: -0, exitDelay: 0, fromY: '10px', toY: '10px' },
      ];
      const omittedSets: (readonly (typeof pipelineKeys)[number][])[] = [
        [],
        ['exitDuration', 'exitEasing', 'exitDelay', 'toOpacity', 'inOpacity', 'toX', 'inX', 'toY', 'inY'],
        ['fromOpacity', 'inOpacity', 'fromX', 'inX', 'fromY', 'inY'],
      ];

      for (const params of cases) {
        for (const omitted of omittedSets) {
          const snapshot = { ...params };
          const prod = omitMotionParams(params, omitted);
          const omittedIndices = omitted.map(key => pipelineKeys.indexOf(key));
          const kernel = codec.decode(omitMotionParamsKernel(codec.encode(params), omittedIndices));
          expectAllOwnEntriesEqual(prod, kernel);
          expectAllOwnEntriesEqual(params, snapshot);
        }
      }
    });

    it('matches createPresenceComponent.In and .Out for omitted options (legacy) and poseProps: [] (opt-in)', () => {
      const codec = createCodec(pipelineKeys, [0, 100, 200, 300, 'ease-in', 'ease-out', 'keep']);
      let received: Record<string, unknown> | undefined;
      const motionFn: PresenceMotionFn<PipelineParams> = params => {
        received = { ...params };
        return { enter: { keyframes: [] }, exit: { keyframes: [] } };
      };
      const LegacyBase = createPresenceComponent(motionFn);
      const EmptyPoseBase = createPresenceComponent(motionFn, { poseProps: [] });

      const runtimeCases: PlainRecord[] = [
        { duration: 100, easing: 'ease-in', delay: 0, custom: 'keep' },
        { duration: 100, exitDuration: 200, easing: 'ease-in', exitEasing: 'ease-out', delay: 0, custom: 'keep' },
        { duration: 0, exitDuration: undefined, delay: 0, exitDelay: undefined },
        { duration: 300, exitDuration: 0 },
      ];

      const configs = [
        { Component: LegacyBase, optInOutTiming: false },
        { Component: EmptyPoseBase, optInOutTiming: true },
      ];

      for (const { Component, optInOutTiming } of configs) {
        for (const runtime of runtimeCases) {
          received = undefined;
          const inRender = render(
            <Component.In {...(runtime as Record<string, unknown>)}>
              <div />
            </Component.In>,
          );
          inRender.unmount();

          const prodIn: PlainRecord = {};
          for (const key of pipelineKeys) {
            if (Object.prototype.hasOwnProperty.call(received!, key)) {
              prodIn[key] = received![key] as MotionParam | undefined;
            }
          }
          const kernelIn = codec.decode(runDirectionalIn([], codec.encode(runtime), [], [], pipelineSlots));
          expectOwnEntriesEqual(prodIn, kernelIn, pipelineKeys);

          received = undefined;
          const outRender = render(
            <Component.Out {...(runtime as Record<string, unknown>)}>
              <div />
            </Component.Out>,
          );
          outRender.unmount();

          const prodOut: PlainRecord = {};
          for (const key of pipelineKeys) {
            if (Object.prototype.hasOwnProperty.call(received!, key)) {
              prodOut[key] = received![key] as MotionParam | undefined;
            }
          }
          const kernelOut = codec.decode(
            runDirectionalOut([], codec.encode(runtime), [], [], pipelineSlots, optInOutTiming),
          );
          expectOwnEntriesEqual(prodOut, kernelOut, pipelineKeys);
        }
      }
    });

    it('matches createPresenceComponent and 2-layer createPresenceComponentVariant .In/.Out pipelines end-to-end', () => {
      const codec = createCodec(pipelineKeys, [
        0,
        100,
        150,
        200,
        250,
        300,
        500,
        0.2,
        0.5,
        0.8,
        1,
        '0px',
        '8px',
        '12px',
        '16px',
        '24px',
        '-8px',
        '-12px',
        '-16px',
        'ease-in',
        'ease-out',
        'linear',
        'v1',
        'v2',
        'caller',
      ]);

      const opacityAxis: CoupledAxisSpec = { fromIdx: 6, inIdx: 7, toIdx: 8, neutral: { kind: 'absent' } };
      const xAxis: CoupledAxisSpec = { fromIdx: 9, inIdx: 10, toIdx: 11, neutral: codec.encodeValue('0px') };
      const yAxis: CoupledAxisSpec = { fromIdx: 12, inIdx: 13, toIdx: 14, neutral: codec.encodeValue('0px') };
      const kernelMappings: CoupledAxisSpec[] = [opacityAxis, xAxis, yAxis];
      const kernelGroups: CoupledAxisSpec[][] = [[xAxis, yAxis]];

      // v1 sets competing sibling defaults (fromY: '24px', toY: '-8px') while v2 sets only fromX/toX;
      // with no caller pose, intermediate neutral fill between v2 and v1 must reset fromY/toY to '0px'.
      const v1: PipelineParams = {
        duration: 150,
        exitDuration: 250,
        easing: 'ease-in',
        exitEasing: 'ease-out',
        fromOpacity: 0.2,
        inOpacity: 0.8,
        toOpacity: 0.5,
        fromX: '16px',
        fromY: '24px',
        toX: '-12px',
        toY: '-8px',
        custom: 'v1',
      };
      const v2: PipelineParams = {
        duration: 200,
        exitDuration: 300,
        fromX: '12px',
        toX: '-16px',
        custom: 'v2',
      };

      let received: Record<string, unknown> | undefined;
      const motionFn: PresenceMotionFn<PipelineParams> = params => {
        received = { ...params };
        return { enter: { keyframes: [] }, exit: { keyframes: [] } };
      };
      const Base = createPresenceComponent(motionFn, {
        poseProps: [
          { from: 'fromOpacity', in: 'inOpacity', to: 'toOpacity' },
          [
            { from: 'fromX', in: 'inX', to: 'toX', neutral: '0px' },
            { from: 'fromY', in: 'inY', to: 'toY', neutral: '0px' },
          ],
        ],
      });
      const Variant1 = createPresenceComponentVariant(Base, v1);
      const Variant2 = createPresenceComponentVariant(Variant1, v2);

      // Include stripped runtime props (passed via untyped spread/cast) and an empty runtime case
      // to exercise both runtime stripping and inter-layer coupled neutral fill precedence.
      const runtimeCases: PlainRecord[] = [
        {},
        { fromX: '8px', toX: '-12px', inX: '8px', exitDuration: 500, custom: 'caller' },
        { duration: 100, exitDuration: undefined, fromX: '8px', toX: '8px', fromOpacity: 0, toOpacity: 1 },
        { duration: 0, easing: 'linear', toY: '-8px', fromY: '12px', inOpacity: 0.5 },
        { fromOpacity: undefined, toOpacity: undefined, exitDuration: 500 },
      ];

      const setups = [
        { Component: Base, layers: [] as PipelineParams[] },
        { Component: Variant1, layers: [v1] },
        { Component: Variant2, layers: [v1, v2] },
      ];

      for (const { Component, layers } of setups) {
        const encodedLayers = layers.map(layer => codec.encode(layer));
        for (const runtime of runtimeCases) {
          received = undefined;
          const inRender = render(
            <Component.In {...(runtime as Record<string, unknown>)}>
              <div />
            </Component.In>,
          );
          inRender.unmount();

          const prodIn: PlainRecord = {};
          for (const key of pipelineKeys) {
            if (Object.prototype.hasOwnProperty.call(received!, key)) {
              prodIn[key] = received![key] as MotionParam | undefined;
            }
          }
          const kernelIn = codec.decode(
            runDirectionalIn(encodedLayers, codec.encode(runtime), kernelMappings, kernelGroups, pipelineSlots),
          );
          expectOwnEntriesEqual(prodIn, kernelIn, pipelineKeys);

          received = undefined;
          const outRender = render(
            <Component.Out {...(runtime as Record<string, unknown>)}>
              <div />
            </Component.Out>,
          );
          outRender.unmount();

          const prodOut: PlainRecord = {};
          for (const key of pipelineKeys) {
            if (Object.prototype.hasOwnProperty.call(received!, key)) {
              prodOut[key] = received![key] as MotionParam | undefined;
            }
          }
          const kernelOut = codec.decode(
            runDirectionalOut(encodedLayers, codec.encode(runtime), kernelMappings, kernelGroups, pipelineSlots, true),
          );
          expectOwnEntriesEqual(prodOut, kernelOut, pipelineKeys);
        }
      }
    });
  });
});
