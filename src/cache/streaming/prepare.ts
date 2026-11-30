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
 * `prepareStreaming`: the cache work of the prepare step, called by
 * `phases/streaming/prepare.ts`.
 *
 * Order: write bindings and `prepare-pending` state; check consumers are absent and the
 * managed area is empty; provision the build tool; restore the base generation (or a Gradle
 * read-only seed); on an aggregator, discover, download and merge worker archives; install
 * base and worker content through the shared installer; optionally mount OverlayFS; install
 * build-tool hooks; write the handoff; and move the state to `build-ready`. Any failure
 * moves the state to `prepare-failed`, which post never claims.
 */

import { timed } from '../../util/timing';
import { resolveLifecycle } from '../../build-tool/lifecycle';
import type { BuildToolLifecycle, LayerInputs } from '../../build-tool/lifecycle-types';
import { mkdir, lstat } from 'node:fs/promises';
import { lineagePrefix } from './codec/native-records';
import { LocalCodec, policySchema } from './store/local-schema';
import {
  frozenModelHeader,
  ownsLocalSnapshot,
  invocationId,
  lineageId,
  type ResolvedModel,
} from './codec/model';
import { contextSchema, type Context, type Role, type Access } from './codec/schema';
import { NativeRoot, assertNoDetachedMetadata, missing, type Failpoint } from './native/native';
import { OwnedStore, completedPreviousOwner } from './store/owned-store';
import { CACHE_METADATA_LOCATOR } from '../metadata-paths';
import {
  invocationAnchor,
  encodeInvocationAnchor,
  type InvocationAnchor,
} from './lifecycle/invocation';
import type { LifecycleOptions } from './lifecycle/lifecycle-options';
import { uint, type Value } from './codec/encoding';
import { assertLifecycleWindow } from './lifecycle/post-admission';
import { MetadataBaseRestore } from './metadata/metadata-base-restore';
import type { MetadataGeneration } from './metadata/metadata-base-records';
import { dependencyGcSchedule, type GcScheduleConfig } from './lifecycle/dependency-gc-schedule';
import { InstallScratch } from './install/install-scratch';
import type { CarriedTree } from './install/install-carried';
import { freezeMetadataInstallPlan } from './install/install-plan';
import { executeInstall } from './install/install-execute';
import {
  discoverWorkerArtifacts,
  acquireWorkerArtifacts,
  type UnmatchedWorkerArtifacts,
} from './worker/worker-service';
import type { DownloadedWorkerArchive } from './worker/worker-download';
import { mergeWorkerArchives, type WorkerMergeResult } from './worker/worker-merge';
import { ordinaryOrder } from './codec/reduction';
import {
  acceptWorkerMerge,
  installWorkerMerge,
  type AcceptedWorkerMerge,
} from './worker/worker-incoming';
import { MetadataSnapshot } from './metadata/metadata-snapshot';
import { MetadataPublicationSource } from './metadata/metadata-publication-source';
import { lifecycleDocuments } from './lifecycle/lifecycle-documents';
import {
  checkHandoffGeneration,
  handoffSchemas,
  hasCompleteSweepBaseline,
  type HandoffHeader,
  type PublisherSweep,
} from './lifecycle/lifecycle-handoff';
import { metadataWorkerRequests, metadataSnapshotRequirements } from './lifecycle/prepare-inputs';
import type { DependencyLayer } from './lifecycle/dependency-layer-descriptor';
import { retireInstallStaging } from './store/owned-retirement';
import { settleNativeCleanup } from './native/native-operation';
import { assertEmptyManagedArea } from './lifecycle/prepare-admission';
import {
  activateOverlay,
  hasPotentialOverlayChanges,
  publisherOverlayAllowed,
  retireOverlay,
  type Overlay,
} from './overlay/overlay';
import type { BaseCacheBackend } from '../backend';
import type { WorkflowArtifactBackend } from '../../delta/backend';

export interface StreamingPrepareRequest extends LifecycleOptions, LayerInputs {
  readonly root: string;
  readonly model: ResolvedModel;
  readonly context: Context;
  readonly nonce: string;
  readonly policy: {
    readonly role: Role;
    readonly access: Access;
    readonly restoreCleanup: 'none' | 'prune-managed';
    readonly gcAgeMs: number | null;
    readonly ordinaryPolicy: 'strict' | 'newer-mtime';
    readonly ordinaryOrder: readonly string[];
  };
  readonly currentRef: string;
  /** Pull-request base branch: restore-only fallback, not recorded in the handoff. */
  readonly baseRef?: string;
  readonly defaultRef?: string;
  readonly captureTempDirectory: string | null;
  readonly artifactRetentionDays: number;
  readonly cleanupEnabled: boolean;
  readonly dependencyGc?: GcScheduleConfig;
  readonly onWorkerWarnings?: (warnings: WorkerMergeResult['warnings']) => void;
  readonly onWorkerGenerationMismatch?: (job: string) => void;
  /** Lets an aggregator proceed without dependent jobs that uploaded no artifact. */
  readonly allowMissingDependentJobs?: boolean;
  readonly onMissingDependentJobs?: (jobs: readonly string[]) => void;
  /** Reporting only: the selected worker artifacts and listed artifacts no request matched. */
  readonly onWorkerDiscovery?: (report: WorkerDiscoveryReport) => void;
  /** Single-writer partitions whose named writer contributed nothing, so the base view carries. */
  readonly onSnapshotFallbacks?: (fallbacks: readonly SnapshotFallback[]) => void;
  readonly saveAnchor: (anchor: string) => void;
  readonly cacheBackend: () => Promise<BaseCacheBackend>;
  readonly artifactBackend?: () => Promise<WorkflowArtifactBackend>;
  readonly provision: () => Promise<void>;
  readonly overlayFs?: boolean;
  readonly installHooks: (
    store: OwnedStore,
    lifecycle: BuildToolLifecycle,
    layered?: boolean,
  ) => Promise<void>;
  readonly now?: () => number;
  readonly fail?: Failpoint;
}

export interface WorkerDiscoveryReport {
  readonly selected: readonly { readonly job: string; readonly attempt: number }[];
  readonly unmatched: UnmatchedWorkerArtifacts | null;
}

export interface SnapshotFallback {
  readonly partition: string;
  readonly writer: string;
  /** False when no previous snapshot was restored, so the partition starts empty. */
  readonly previous: boolean;
}

export type PrepareRestoreStatus =
  | 'feature-unavailable'
  | 'miss'
  | 'current-lineage-hit'
  | 'fallback-lineage-hit'
  | 'current-lineage-partial-hit'
  | 'fallback-lineage-partial-hit';

export interface StreamingPrepareResult {
  readonly restoreStatus: PrepareRestoreStatus;
  readonly store: OwnedStore;
  readonly anchor: InvocationAnchor;
  readonly cutoff: number;
  readonly restoredKey: string | null;
  readonly dependencyGc: ReturnType<typeof dependencyGcSchedule> | undefined;
  readonly workerCount: number;
  readonly dependencyLayer: DependencyLayer | null;
  readonly lifecycle: BuildToolLifecycle;
  readonly overlay: Overlay | null;
}

const rows = async function* (values: readonly Value[]) {
  yield* values;
};
/** One normal prepare attempt. Interrupted namespaces never dispatch a resume operation. */
export async function prepareStreaming(
  input: StreamingPrepareRequest,
): Promise<StreamingPrepareResult> {
  const request = Object.freeze({
    ...input,
    context: contextSchema.parse(input.context),
    policy: Object.freeze({
      ...input.policy,
      ordinaryOrder: Object.freeze(ordinaryOrder(input.policy.ordinaryOrder)),
    }),
    defaultRef: input.defaultRef === input.currentRef ? undefined : input.defaultRef,
  });
  const lifecycle = await resolveLifecycle(request.context[7], request.lifecycle);
  lifecycle.dependencyLayer?.assertInputs(
    request.model,
    { ...request.policy, context: request.context },
    request.policy.restoreCleanup,
    request,
  );
  const signal = request.signal ?? new AbortController().signal,
    options = Object.freeze({
      ...request,
      signal,
      maxDirectoryEntries: request.maxDirectoryEntries ?? 100000,
    }),
    id = invocationId(request.context, request.nonce);
  const assertCurrent = (): undefined => {
    signal.throwIfAborted();
    if (request.assertCurrent() !== undefined) {
      throw new Error('Prepare lifetime assertion must be synchronous.');
    }
  };
  if (request.policy.gcAgeMs !== null && uint(request.policy.gcAgeMs) === 0) {
    throw new Error('Invalid GC age.');
  }
  if (
    !request.cleanupEnabled &&
    (request.policy.gcAgeMs !== null || request.policy.restoreCleanup !== 'none')
  ) {
    throw new Error('Disabled cleanup has active deletion policy.');
  }
  if (request.policy.role !== 'distributed-aggregator' && request.policy.ordinaryOrder.length) {
    throw new Error('Only an aggregator applies dependent workers.');
  }
  try {
    await lstat(request.root);
  } catch (error) {
    if (!missing(error)) {
      throw error;
    }
    signal.throwIfAborted();
    await assertNoDetachedMetadata(request.root);
    await mkdir(request.root, { recursive: true });
  }
  const root = await NativeRoot.bind(request.root);
  await completedPreviousOwner(root);
  assertCurrent();
  const codec = new LocalCodec({
      model: request.model,
      context: request.context,
      invocation: id,
      role: request.policy.role,
      access: request.policy.access,
    }),
    store = await OwnedStore.bind(root, codec, request.fail),
    docs = lifecycleDocuments(codec.options);
  await store.makeParents(CACHE_METADATA_LOCATOR);
  let anchor = invocationAnchor(store.root, request.context, request.nonce);
  request.saveAnchor(encodeInvocationAnchor(anchor));
  if (await store.root.stat(store.prefix.slice(0, -1))) {
    throw new Error(
      'Existing invocation namespace; use a fresh dedicated root or handle retained data manually.',
    );
  }
  const start = uint((request.now ?? Date.now)()),
    age = request.policy.gcAgeMs,
    publisher = request.policy.role !== 'distributed-worker',
    ordinaryAge = publisher && request.dependencyGc ? null : age;
  const policy = policySchema.parse([
    'policy',
    1,
    request.policy.role,
    request.policy.access,
    request.policy.restoreCleanup,
    ordinaryAge === null ? 'off' : 'timestamp',
    ordinaryAge === null ? null : Math.max(0, start - ordinaryAge),
    null,
    request.policy.ordinaryPolicy,
    options.maxDirectoryEntries,
    request.policy.ordinaryOrder,
  ]);
  const model = await store.writeStream(
    'model',
    { ...options, partition: null },
    rows([
      frozenModelHeader(request.model),
      ...request.model.partitions.map((p) => ['partition', ...p] as Value),
    ]),
    signal,
  );
  let bindings = docs.bindings.parse([
    'bindings',
    2,
    id,
    request.context,
    request.nonce,
    [store.root.path, store.root.binding],
    model,
    request.model.familyProjection,
    policy,
  ]);
  await store.initialize(bindings);
  let seed: DependencyLayer | undefined;
  let overlay: Overlay | undefined;
  let restored: MetadataBaseRestore | undefined,
    merged: WorkerMergeResult | undefined,
    accepted: AcceptedWorkerMerge | undefined,
    inherited: InstallScratch | undefined,
    carried: CarriedTree | undefined;
  const snapshots = new Set<MetadataSnapshot>(),
    downloads: DownloadedWorkerArchive[] = [];
  let failure: unknown, answer: StreamingPrepareResult | undefined;
  try {
    await timed(options, 'restore preconditions', async () => {
      await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
      assertCurrent();
      await lifecycle.assertRestoreConsumersAbsent(signal);
      assertCurrent();
      await assertEmptyManagedArea(store.root, request.model, options);
    });
    await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
    await store.makeParents(store.prefix + 'install/pending');
    const installOwner = (await store.root.stat(store.prefix + 'install'))!;
    if (installOwner[3] !== store.root.binding[3]) {
      throw new Error('Cross-filesystem install staging.');
    }
    assertCurrent();
    await request.provision();
    await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
    const cache = await request.cacheBackend(),
      unavailable = !cache.isFeatureAvailable();
    const scheduleAt = uint((request.now ?? Date.now)());
    const sweepSchedule = (generation: MetadataGeneration | null) =>
      request.dependencyGc &&
      dependencyGcSchedule(request.dependencyGc, generation ?? undefined, scheduleAt);
    const writableCapture =
      request.policy.access === 'writable' &&
      (request.context[7] !== 'gradle' || !request.existingDependencyLayer);
    restored = await timed(
      options,
      'base discovery and admission',
      () =>
        MetadataBaseRestore.acquire(store, unavailable ? null : cache, request, {
          ...options,
          baseSourceMode: (generation) => {
            if (
              request.policy.restoreCleanup !== 'none' ||
              (publisher &&
                writableCapture &&
                age !== null &&
                sweepSchedule(generation)?.due === 'true')
            ) {
              return undefined;
            }
            return request.policy.access === 'read-only' || !publisher
              ? 'trusted-boundaries'
              : 'trusted-summary';
          },
        }),
      (r) => (unavailable ? 'unavailable' : r.key ? 'hit' : 'miss'),
    );
    const dependencyGc = sweepSchedule(restored.generation);
    const sweepCapture = dependencyGc?.due === 'true' && request.policy.access === 'writable';
    const qualifiedCapture = dependencyGc?.due === 'true' && writableCapture;
    const publisherSweep =
      publisher &&
      qualifiedCapture &&
      age !== null &&
      hasCompleteSweepBaseline(request.model, restored.entries);
    const mountTarget =
      !sweepCapture &&
      request.policy.access === 'writable' &&
      request.overlayFs &&
      request.overlayMount &&
      request.policy.restoreCleanup === 'none'
        ? await lifecycle.overlay?.prepareTarget(store, restored, request)
        : undefined;
    if (!sweepCapture && mountTarget === undefined) {
      seed = await lifecycle.dependencyLayer?.prepare(
        store,
        restored,
        request.policy.restoreCleanup,
        request,
        options,
      );
    }
    await store.fail('prepare-between-seed-and-live');
    const requests = metadataWorkerRequests(store, policy),
      required = new Set(request.policy.ordinaryOrder),
      admitted = new Set(required);
    if (requests.length) {
      if (!request.artifactBackend) {
        throw new Error('Required artifact backend is missing.');
      }
      const backend = await request.artifactBackend();
      let unmatched: UnmatchedWorkerArtifacts | null = null;
      const selected = await timed(options, 'worker discovery', () =>
        discoverWorkerArtifacts(backend, request.model, request.context, requests, {
          signal,
          allowMissingRequired: request.allowMissingDependentJobs,
          onUnmatched: (u) => (unmatched = u),
        }),
      );
      request.onWorkerDiscovery?.({
        selected: selected.map((s) => ({ job: s.context[4], attempt: s.context[5] })),
        unmatched,
      });
      // A missing job contributes nothing, and its authoritative snapshots fall back to the base.
      // It stays in the required set, so it still prevents full sweep coverage.
      const missing = [...required].filter(
        (job) => !selected.some((artifact) => artifact.context[4] === job),
      );
      if (missing.length) {
        missing.forEach((job) => admitted.delete(job));
        request.onMissingDependentJobs?.(missing);
      }
      downloads.push(
        ...(await acquireWorkerArtifacts(store, backend, selected, {
          signal,
          timing: options.timing,
        })),
      );
    }
    const pristine =
      mountTarget !== undefined &&
      publisher &&
      downloads.length === 0 &&
      publisherOverlayAllowed(request.model, ordinaryAge !== null, request.cleanupEnabled) &&
      !(await hasPotentialOverlayChanges(store, store.root.path, '', options));
    const selectedJobs = new Set(downloads.map((download) => download.context[4]));
    // Pins already refer to the exact materialized base BEFORE extras or worker overlays.
    const fallback = new Map<string, MetadataSnapshot>(),
      fallbacks: SnapshotFallback[] = [];
    for (const entry of restored.entries) {
      const partition = request.model.partitions.find((p) => p[0] === entry[1])!;
      if (
        request.policy.role === 'distributed-worker' ||
        request.policy.access === 'read-only' ||
        partition[3] !== 'single-writer' ||
        ownsLocalSnapshot(partition, store.codec.options) ||
        selectedJobs.has(partition[4]!)
      ) {
        continue;
      }
      let snapshot: MetadataSnapshot;
      const source = restored.context!.source(entry[1]);
      if (entry[2] === 'available' && source?.upstream.kind === 'native-metadata') {
        const publication = MetadataPublicationSource.borrow(source);
        try {
          snapshot = await MetadataSnapshot.copy(
            publication,
            entry[1],
            ['base', source.upstream.source.reference],
            options,
          );
        } finally {
          await publication.dispose();
        }
      } else {
        snapshot = await MetadataSnapshot.empty(
          store,
          entry[1],
          ['empty', entry[2] === 'empty' ? 'generation' : entry[2] === 'cold' ? 'cold' : 'miss'],
          options,
        );
      }
      snapshots.add(snapshot);
      fallback.set(entry[1], snapshot);
      fallbacks.push({
        partition: entry[1],
        writer: partition[4]!,
        previous: entry[2] === 'available' || entry[2] === 'empty',
      });
    }
    if (fallbacks.length) {
      request.onSnapshotFallbacks?.(fallbacks);
    }
    if (downloads.length) {
      merged = await timed(options, 'shared worker validation and merge', () =>
        mergeWorkerArchives(
          store,
          downloads.map((download) => download.input()),
          {
            ...options,
            ordinaryOrder: request.policy.ordinaryOrder,
            ordinaryPolicy: request.policy.ordinaryPolicy,
            snapshots: metadataSnapshotRequirements(store, admitted, fallback),
            sweep: restored!.key
              ? {
                  generationKey: restored!.key,
                  force: publisherSweep ? dependencyGc?.force : undefined,
                }
              : undefined,
          },
        ),
      );
      request.onWorkerWarnings?.(merged.warnings);
    }
    const prune = request.policy.restoreCleanup === 'prune-managed' && restored.generation !== null;
    for (const entry of restored.entries) {
      if (
        (entry[2] === 'miss' || entry[2] === 'cold') &&
        (prune || request.model.partitions.find((p) => p[0] === entry[1])![3] === 'single-writer')
      ) {
        await restored.context!.declareEmpty(entry[1], signal);
      }
    }
    if (
      publisherSweep &&
      (request.policy.role === 'standalone' ||
        dependencyGc?.force ||
        (required.size > 0 && [...required].every((job) => merged?.sweep?.jobs.includes(job))))
    ) {
      inherited = await InstallScratch.create(store, request.budget);
    }
    const cold = new Set(restored.context!.cold.flat());
    if (
      request.model.partitions.some((p) => {
        const source = restored!.context!.source(p[0]);
        return source && (!cold.has(p[0]) || source.upstream.kind === 'declared-empty');
      })
    ) {
      await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
      const plan = await timed(options, 'shared base install planning', () =>
        freezeMetadataInstallPlan(store, restored!.context!, request.budget, {
          ...options,
          pruneAggregates: prune,
        }),
      );
      // A following worker install plans from the tree this install leaves, without a walk.
      carried = await timed(options, 'base install', () =>
        executeInstall(store, plan, request.budget, { signal, inherited, carry: !!merged }),
      );
    }
    await store.fail('prepare-base-installed');
    if (merged) {
      accepted = await timed(options, 'worker acceptance', () =>
        acceptWorkerMerge(store, merged!, request.budget, signal, options.timing),
      );
      for (const job of accepted.generationMismatches) {
        request.onWorkerGenerationMismatch?.(job);
      }
      merged = undefined;
      for (const snapshot of accepted.snapshots) {
        snapshots.add(snapshot);
      }
      for (const snapshot of accepted.snapshots) {
        fallback.set(snapshot.partition, snapshot);
      }
      if (accepted.incoming.length) {
        const current = carried;
        carried = undefined;
        const installed = await timed(options, 'worker install', () =>
          installWorkerMerge(
            store,
            accepted!,
            request.budget,
            signal,
            () => assertLifecycleWindow(store, bindings, { signal, assertCurrent }),
            current,
          ),
        );
        for (const snapshot of installed) {
          snapshots.add(snapshot);
          fallback.set(snapshot.partition, snapshot);
        }
      }
    }
    await carried?.dispose();
    carried = undefined;
    await store.fail('prepare-workers-installed');
    let sweep: PublisherSweep | null = null;
    if (publisherSweep) {
      const mode =
        request.policy.role === 'standalone'
          ? 'complete'
          : accepted
            ? accepted.sweep?.mode
            : dependencyGc?.force
              ? 'forced'
              : undefined;
      if (mode) {
        if (!inherited) {
          throw new Error('Missing installed sweep baseline.');
        }
        const baseline = await store.writeStream(
          'sweep-baseline',
          { ...options, partition: null },
          inherited.rows(0, inherited.position),
          signal,
        );
        sweep = [mode, Math.max(0, start - age), accepted?.sweep?.activity ?? null, baseline];
      }
    }
    await inherited?.close();
    inherited = undefined;
    const activity =
      accepted?.activity ??
      (await store.writeStream(
        'activity',
        { ...options, partition: null },
        rows([
          ['dir-open', ''],
          ['dir-close', ''],
        ]),
        signal,
      ));
    for (const entry of restored.entries) {
      entry[4] = fallback.get(entry[1])?.sourceDescriptor() ?? null;
    }
    await timed(options, 'install staging retirement', () =>
      retireInstallStaging(store, installOwner, options, assertCurrent),
    );
    // Recoverable mount failure keeps the writable home installed above.
    if (
      mountTarget !== undefined &&
      (!publisher ||
        publisherOverlayAllowed(
          request.model,
          ordinaryAge !== null && !accepted?.incompleteUsage,
          request.cleanupEnabled,
        ))
    ) {
      const target = mountTarget === '' ? store.root.binding : await store.root.stat(mountTarget);
      if (target?.[2] === 'directory') {
        overlay = await activateOverlay(store, mountTarget, target, request.overlayMount!);
      }
      if (overlay && mountTarget === '') {
        anchor = invocationAnchor(store.root, request.context, request.nonce);
        request.saveAnchor(encodeInvocationAnchor(anchor));
      }
    }
    await request.installHooks(store, lifecycle, !!(seed || overlay));
    await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
    const cutoff = uint((request.now ?? Date.now)());
    const workerSweepCapture = qualifiedCapture && !publisher;
    bindings = docs.bindings.parse(bindings);
    bindings[8][7] = cutoff;
    if (accepted?.incompleteUsage) {
      bindings[8][5] = 'off';
      bindings[8][6] = null;
    }
    const header: HandoffHeader = handoffSchemas(codec).header.parse([
      'handoff',
      5,
      request.currentRef,
      request.defaultRef ?? null,
      request.captureTempDirectory,
      request.artifactRetentionDays,
      request.cleanupEnabled ? 'enabled' : 'disabled',
      accepted?.incompleteUsage ? null : ordinaryAge,
      restored.key && restored.record ? [restored.key, restored.record] : null,
      activity,
      cutoff,
      downloads.length,
      seed ?? null,
      overlay ?? null,
      overlay && publisher ? (pristine ? 'pristine' : 'other') : null,
      workerSweepCapture ? 'worker-capture' : sweep,
    ]);
    checkHandoffGeneration(
      store,
      header,
      restored.entries,
      restored.generation,
      bindings[8],
      lifecycle,
    );
    const handoff = await timed(options, 'handoff creation', () =>
      store.writeStream(
        'handoff',
        { ...options, partition: null },
        rows([header, ...restored!.entries]),
        signal,
      ),
    );

    // Retire operation-owned metadata before the successful main/post handoff.
    await timed(options, 'cleanup and retirement', () =>
      settleNativeCleanup([
        () => accepted?.dispose(),
        () => restored?.dispose(),
        ...downloads.map((download) => () => download.dispose()),
        ...[...snapshots].map(
          (snapshot) => () =>
            [...fallback.values()].includes(snapshot) ? snapshot.dispose() : snapshot.retire(),
        ),
      ]),
    );
    const state = docs['local-state'].parse(await store.state()),
      oldBindings = state[5];
    const nextBindings = await store.writeDocument(bindings);
    state[3]++;
    state[4] = 'build-ready';
    state[5] = codec.schemas.ref('bindings').parse(nextBindings);
    state[6] = codec.schemas.ref('handoff').parse(handoff);
    await store.fail('prepare-before-build-ready');
    await store.updateState(state);
    await store.retireReplacedDocument(oldBindings);
    await store.fail('prepare-ready');
    await assertLifecycleWindow(store, bindings, { signal, assertCurrent });
    const allCold = restored.entries.every((entry) => entry[2] === 'cold'),
      key = allCold ? null : restored.key;
    let restoreStatus: PrepareRestoreStatus = unavailable ? 'feature-unavailable' : 'miss';
    if (key) {
      const current = key.startsWith(
          lineagePrefix(request.model.family, lineageId(request.currentRef)),
        ),
        partial = restored.entries.some((entry) => entry[2] === 'cold');
      restoreStatus = current
        ? partial
          ? 'current-lineage-partial-hit'
          : 'current-lineage-hit'
        : partial
          ? 'fallback-lineage-partial-hit'
          : 'fallback-lineage-hit';
    }
    answer = {
      restoreStatus,
      store,
      anchor,
      cutoff,
      restoredKey: key,
      dependencyGc,
      workerCount: downloads.length,
      dependencyLayer: seed ?? null,
      lifecycle,
      overlay: overlay ?? null,
    };
  } catch (error) {
    failure = error;
  }
  try {
    await timed(options, 'cleanup and retirement', () =>
      settleNativeCleanup(
        [
          () => inherited?.close(),
          () => carried?.dispose(),
          () => merged?.dispose(),
          () => accepted?.dispose(),
          () => restored?.dispose(),
          ...downloads.map((download) => () => download.dispose()),
          ...[...snapshots].map(
            (snapshot) => () => (failure === undefined ? snapshot.dispose() : snapshot.retire()),
          ),
        ],
        failure,
      ),
    );
  } catch (error) {
    failure = error;
  }
  if (failure !== undefined) {
    if (overlay) {
      try {
        await retireOverlay(store, overlay, request.overlayMount!);
      } catch (cleanup) {
        failure = new AggregateError(
          [failure, cleanup],
          'Private OverlayFS state retained at ' + store.root.resolve(overlay[2]),
        );
      }
    }
    if (seed) {
      try {
        await lifecycle.dependencyLayer!.retire(store, seed, options);
      } catch (cleanup) {
        failure = new AggregateError(
          [failure, cleanup],
          'Private dependency layer retained at ' + store.root.resolve(seed[2]),
        );
      }
    }
    try {
      const state = docs['local-state'].parse(await store.state());
      state[3]++;
      state[4] = 'prepare-failed';
      state[7] = null;
      await store.updateState(state);
    } catch (status) {
      throw new AggregateError(
        [failure, status],
        'Prepare failed and failure status could not be written.',
        { cause: status },
      );
    }
    throw failure;
  }
  return answer!;
}
