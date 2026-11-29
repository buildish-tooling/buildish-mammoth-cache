/*
 * Copyright 2026 The Buildish Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * `acceptWorkerMerge` and `installWorkerMerge`: final acceptance of a completed merge and its
 * installation into the live tree through the shared installer. See
 * [complete-unit and final acceptance](../../../../docs/dev/cache-protocol.md#complete-unit-and-final-acceptance).
 */

import { timed, type TimingOptions } from '../../../util/timing';
import type { OwnedStore, Reference } from '../store/owned-store';
import { TreeTopologyConflict } from '../store/tree-state';
import { equal, tuple } from '../codec/encoding';
import { ordinaryOrder } from '../codec/reduction';
import { claimCompletedWorkerInputs, type WorkerMergeResult } from './worker-merge';
import { writeSelectedActivity } from './worker-activity-union';
import { WorkerNativeIndex } from './worker-native';
import { MetadataSnapshot } from '../metadata/metadata-snapshot';
import type { SnapshotDescriptor } from '../lifecycle/lifecycle-handoff';
import { settleNativeCleanup } from '../native/native-operation';
import {
  MetadataInstallContext,
  type IndexedMetadataInput,
} from '../metadata/metadata-install-context';
import { freezeMetadataInstallPlan } from '../install/install-plan';
import { executeInstall } from '../install/install-execute';
import type { CarriedTree } from '../install/install-carried';
import type { PublisherSweep } from '../lifecycle/lifecycle-handoff';
import { DirectoryBreadthError, type WorkingBudget } from '../codec/working-budget';

export interface AcceptedWorkerMerge {
  dispose(): Promise<void>;
  readonly incoming: readonly IndexedMetadataInput[];
  /** Inherited snapshots; selected worker snapshots come from {@link installWorkerMerge}. */
  readonly snapshots: readonly MetadataSnapshot[];
  readonly activity: Reference;
  readonly incompleteUsage: boolean;
  readonly sweep: { readonly mode: PublisherSweep[0]; readonly activity: Reference | null } | null;
  readonly generationMismatches: readonly string[];
  readonly work: Readonly<{
    activityDirectoryListings: number;
    activityIndexDirectories: number;
  }>;
}

const accepted = new WeakMap<
  object,
  {
    store: OwnedStore;
    max: number;
    context: MetadataInstallContext;
    snapshots: readonly { input: IndexedMetadataInput; origin: SnapshotDescriptor[4] }[];
    timing?: TimingOptions['timing'];
  }
>();
// Protocol: docs/dev/cache-protocol.md#complete-unit-and-final-acceptance.
// No incoming partition escapes until ALL archives, activity and native staging have
// completed. The install executor (`install/install-execute.ts`) retains exclusive
// responsibility for current/preimage/backup/install.
export async function acceptWorkerMerge(
  store: OwnedStore,
  result: WorkerMergeResult,
  budget: WorkingBudget,
  signal = new AbortController().signal,
  timing?: TimingOptions['timing'],
): Promise<AcceptedWorkerMerge> {
  if (result.stage.budget !== budget) {
    throw new Error('Worker acceptance requires the shared working budget.');
  }
  const options = { timing, signal };
  const input = claimCompletedWorkerInputs(store, result),
    snapshots: MetadataSnapshot[] = [...result.inheritedSnapshots],
    selected: { partition: string; origin: SnapshotDescriptor[4] }[] = [];
  // Selected inputs are bound at acceptance: install admission closes the context's routing.
  let nativeIndex: WorkerNativeIndex | undefined, context: MetadataInstallContext | undefined;
  try {
    await store.assertNoIntents();
    const state = tuple(await store.state()),
      bindings = store.codec.schemas.documents.bindings.parse(
        await store.readDocument(state[5], 'bindings'),
      ),
      policy = bindings[8];
    equal(
      [policy[8], policy[9], ordinaryOrder(policy[10])],
      [input.policy, input.max, input.order],
      'worker selection policy',
    );
    const published = await timed(options, 'worker staging publication', () =>
      result.stage.publish('install', signal),
    );
    nativeIndex = await timed(options, 'worker native validation and index construction', () =>
      WorkerNativeIndex.capture(store, published, budget, signal, input.max),
    );
    // Selected snapshots adopt the staging their install leaves behind (installWorkerMerge).
    for (const partition of result.selectedSnapshots) {
      const origin = result.snapshotOrigins.find((row) => row.partition === partition);
      if (!origin || !published.some((part) => part.partition === partition)) {
        throw new Error('Missing selected snapshot origin.');
      }
      selected.push({ partition, origin: ['worker', origin.producerId] });
    }
    const activityWork = { listings: 0, indexDirectories: 0 };
    const activity = Object.freeze(
      await timed(options, 'worker selected activity preparation', () =>
        writeSelectedActivity(
          store,
          result.activity,
          nativeIndex!,
          budget,
          signal,
          input.max,
          activityWork,
        ),
      ),
    ) as Reference;
    let sweep: AcceptedWorkerMerge['sweep'] = null;
    if (result.sweep) {
      const qualifying = new Set(result.sweep.jobs);
      const mode =
        input.order.length > 0 && input.order.every((job) => qualifying.has(job))
          ? 'complete'
          : result.sweep.force
            ? 'forced'
            : null;
      if (mode) {
        const sweepActivity = result.sweep.activity;
        const reuse =
          result.sweep.coveredPartitions.size === 0 &&
          sweepActivity.length === result.activity.length &&
          sweepActivity.every((projection, i) => projection === result.activity[i]);
        try {
          // A different usage view needs its own union against the same admitted native index.
          const ref = reuse
            ? null
            : await timed(options, 'worker sweep activity preparation', () =>
                writeSelectedActivity(
                  store,
                  sweepActivity,
                  nativeIndex!,
                  budget,
                  signal,
                  input.max,
                  activityWork,
                  result.sweep!.coveredPartitions,
                ),
              );
          if (ref) {
            Object.freeze(ref);
          }
          sweep = Object.freeze({ mode, activity: ref });
        } catch (error) {
          // Conflicting usage in the sweep view never changes ordinary archive admission.
          if (
            !(error instanceof TreeTopologyConflict) &&
            !(error instanceof DirectoryBreadthError && error.phase === 'tree validation')
          ) {
            throw error;
          }
        }
      }
    }
    for (const snapshot of result.inheritedSnapshots) {
      await timed(
        options,
        `worker inherited snapshot verification [partition=${snapshot.partition}]`,
        () => snapshot.verify(signal, budget, input.max),
      );
    }
    // Every archive/loser/seal/EOF, activity and snapshot gate completed before this transfer.
    context = MetadataInstallContext.fromWorkerNative(store, nativeIndex, result, {
      budget,
      signal,
      maxDirectoryEntries: input.max,
    });
    const incoming = published.map((part) => context!.source(part.partition)!);
    signal.throwIfAborted();
    result.stage.adopt();
    await timed(options, 'worker merge retirement', () => result.dispose());
    signal.throwIfAborted();
    const value: AcceptedWorkerMerge = Object.freeze({
      dispose: async () => {
        accepted.delete(value);
        const results = await Promise.allSettled([context!.dispose()]);
        const failed = results.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failed.length) {
          throw new AggregateError(
            failed.map((result) => result.reason),
            'Worker accepted owners cleanup failed.',
          );
        }
      },
      incoming: Object.freeze(incoming),
      snapshots: Object.freeze(snapshots),
      activity,
      incompleteUsage: result.summaries.some((summary) => summary.identity[1] === 2),
      sweep,
      generationMismatches: result.generationMismatches,
      work: Object.freeze({
        activityDirectoryListings: activityWork.listings,
        activityIndexDirectories: activityWork.indexDirectories,
      }),
    });
    accepted.set(value, {
      store,
      max: input.max,
      context,
      snapshots: Object.freeze(
        selected.map(({ partition, origin }) => ({ input: context!.source(partition)!, origin })),
      ),
      timing,
    });
    if (!incoming.length) {
      await context.dispose();
    }
    return value;
  } catch (error) {
    const settled = await timed(
        options,
        'worker acceptance failure cleanup',
        () => Promise.allSettled([context?.dispose(), nativeIndex?.dispose(), result.dispose()]),
        (outcomes) =>
          outcomes.some((result) => result.status === 'rejected') ? 'failed' : 'success',
      ),
      failures = settled
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => r.reason);
    if (failures.length) {
      throw new AggregateError(
        [error, ...failures],
        'Worker acceptance failed; owned cleanup blocked.',
        { cause: error },
      );
    }
    throw error;
  }
}
/**
 * One install attempt; the running installer owns partial native cleanup. Returns the selected
 * worker snapshots, which adopt the staging the install leaves behind.
 */
export async function installWorkerMerge(
  store: OwnedStore,
  result: AcceptedWorkerMerge,
  budget: WorkingBudget,
  signal = new AbortController().signal,
  beforeInstall?: () => Promise<void>,
  current?: CarriedTree,
): Promise<readonly MetadataSnapshot[]> {
  const binding = accepted.get(result);
  if (!binding || binding.store !== store) {
    await current?.dispose();
    throw new Error('Unbound accepted worker merge.');
  }
  let plan;
  try {
    plan = await freezeMetadataInstallPlan(store, binding.context, budget, {
      signal,
      maxDirectoryEntries: binding.max,
      current,
    });
  } finally {
    await current?.dispose();
  }
  await beforeInstall?.();
  const snapshots: MetadataSnapshot[] = [],
    options = { timing: binding.timing, signal };
  try {
    await executeInstall(store, plan, budget, {
      signal,
      installed: async () => {
        for (const { input, origin } of binding.snapshots) {
          snapshots.push(
            await timed(options, `worker snapshot adoption [partition=${input.partition}]`, () =>
              MetadataSnapshot.adoptInstalled(input, origin, {
                budget,
                signal,
                maxDirectoryEntries: binding.max,
              }),
            ),
          );
        }
      },
    });
  } catch (error) {
    await settleNativeCleanup(
      snapshots.map((snapshot) => () => snapshot.retire()),
      error,
    );
    throw error;
  }
  return Object.freeze(snapshots);
}
