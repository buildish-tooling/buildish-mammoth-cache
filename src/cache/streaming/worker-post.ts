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
 * `postStreamingWorker`: post for distributed workers. Like base post it first settles
 * build-tool consumers, then captures observations, runs ordinary GC on its writable head,
 * builds the worker archive from the selected contributions and uploads it once
 * (`worker-uploaded`, or `abandoned`). Consumers that cannot settle skip the upload
 * (`skipped-not-quiescent`).
 * `postFailedPrepareLayer` is the cleanup-only post for a Gradle seed or overlay whose
 * prepare did not reach its activation marker.
 */

import { ExclusiveWindow } from './lifecycle/quiescence';
import {
  projectOverlay,
  retireOverlay,
  verifyOverlay,
  type OverlayCapture,
} from './overlay/overlay';
import { timed } from '../../util/timing';
import { OpenedInvocation, type InvocationAnchor } from './lifecycle/invocation';
import type { LifecycleOptions } from './lifecycle/lifecycle-options';
import { PostAttempt } from './lifecycle/lifecycle-attempt';
import { captureObservations } from './observation/observation-capture';
import type { ObservationIndex } from './observation/observation-index';
import { GcSurvivorOwner } from './observation/gc-execute';
import {
  freezeWorkerArtifact,
  uploadWorkerArtifact,
  WorkerUploadUnconfirmed,
} from './worker/worker-service';
import type { Failpoint } from './native/native';
import type { WorkflowArtifactBackend } from '../../delta/backend';
import type { PartitionSummaries } from './observation/partition-summaries';
import { settleNativeCleanup } from './native/native-operation';
import { MetadataSnapshot } from './metadata/metadata-snapshot';
import type { WorkerSweepEvidence } from './worker/worker-state';

export interface WorkerPostRequest extends LifecycleOptions {
  readonly anchor: InvocationAnchor;
  readonly fail?: Failpoint;
  readonly removeHooks?: () => Promise<void>;
  readonly artifactBackend: () => Promise<WorkflowArtifactBackend>;
  readonly summaries?: PartitionSummaries;
  readonly onCaptureInfo?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
  /** Whether a build in this job failed or did not finish; read only for sweep evidence. */
  readonly buildFailed?: () => Promise<boolean>;
}

/** One fresh post operation; no source/package pointer can authorize replay or upload retry. */
export async function postStreamingWorker(input: WorkerPostRequest) {
  const opened = await OpenedInvocation.open(input.anchor, input.budget, input.cleanupSignal),
    request = Object.freeze({ ...input, maxDirectoryEntries: opened.bindings[8][9] }),
    attempt = await PostAttempt.open(opened, request),
    store = attempt.store;
  let captured: ObservationIndex | undefined, owner: GcSurvivorOwner | undefined;
  const [, , , , , , , , , , , , seed, overlay] = attempt.handoff.header;
  const dependencyLayer = attempt.layerLifecycle?.dependencyLayer;
  let overlayCapture: OverlayCapture | undefined;
  let clearProjection: (() => void) | undefined;
  let overlayRetired = false;
  let overlayRetirementStarted = false;
  let seedSettled = false,
    settledConsumers = false;
  const clearCapture = () => {
    clearProjection?.();
    clearProjection = undefined;
    overlayCapture?.dispose?.();
    overlayCapture = undefined;
  };
  const finish = async (terminal: Parameters<PostAttempt['finish']>[0]) => {
    clearCapture();
    if (overlay) {
      attempt.assert();
      overlayRetirementStarted = true;
      await retireOverlay(store, overlay, request.overlayMount!);
      overlayRetired = true;
    }
    if (seed && !seedSettled) {
      attempt.assert();
      await dependencyLayer!.retire(store, seed, request);
      seedSettled = true;
    }
    await attempt.finish(terminal);
  };
  let failure: unknown,
    answer:
      | { outcome: 'abandoned' }
      | { outcome: 'worker-uploaded'; name: string }
      | { outcome: 'skipped-not-quiescent'; message: string }
      | undefined;
  try {
    if (
      store.codec.options.role !== 'distributed-worker' ||
      store.codec.options.access !== 'writable'
    ) {
      throw new Error('Worker post requires writable worker role.');
    }
    if (attempt.state[4] === 'completed') {
      const terminal = attempt.state[7]!;
      await attempt.guard();
      if (terminal[1] === 'abandoned') {
        answer = { outcome: 'abandoned' };
      } else if (terminal[1] === 'worker-uploaded') {
        answer = { outcome: 'worker-uploaded', name: terminal[4]! };
      } else if (terminal[1] === 'skipped-not-quiescent') {
        answer = { outcome: 'skipped-not-quiescent', message: 'consumers remain.' };
      } else {
        throw new Error('Worker has no completion artifact.');
      }
    } else {
      if (seed) {
        await dependencyLayer!.verify(store, seed);
      }
      if (overlay) {
        if (!request.overlayMount) {
          throw new Error('OverlayFS mount driver unavailable in post.');
        }
        await verifyOverlay(store, overlay, request.overlayMount);
      }
      // A cancelled or failed build can leave a busy daemon writing to the cache root.
      const gate = await timed(
        request,
        'consumer quiescence',
        () =>
          ExclusiveWindow.establish(store, request.budget, {
            ...request,
            workerHandoff: attempt.handoff,
          }),
        (r) => r.status,
      );
      if (gate.status !== 'ready') {
        if (seed || overlay) {
          throw new Error(
            'Layer consumers could not settle; ' +
              (seed
                ? 'seed retained at ' + dependencyLayer!.path(store, seed)
                : 'OverlayFS state retained at ' + store.root.resolve(overlay![2])) +
              ': ' +
              gate.message,
          );
        }
        const message = 'Worker upload skipped: ' + gate.message;
        request.onWarning?.(message);
        await attempt.finish(['outcome', 'skipped-not-quiescent', null, null, null]);
        answer = { outcome: 'skipped-not-quiescent', message };
      } else {
        attempt.attachWindow(gate.window);
        settledConsumers = true;
        const options = { ...request, signal: attempt.signal, attempt };
        await request.removeHooks?.();
        await attempt.guard();
        if (overlay) {
          await verifyOverlay(store, overlay, request.overlayMount!);
          overlayCapture = await attempt.layerLifecycle!.overlay!.capture(store, overlay, options);
          clearProjection = projectOverlay(store, overlay, overlayCapture.useMerged);
        }
        const observation = await timed(options, 'observation capture and index construction', () =>
          captureObservations(store, {
            ...options,
            retainIndex: true,
            summaries: request.summaries,
            overlayCapture,
          }),
        );
        captured = observation.index!;
        const capturedAt = Date.now();
        const { header, entries, workerSweepCapture } = attempt.handoff;
        const sweep: WorkerSweepEvidence | undefined =
          workerSweepCapture && capturedAt >= header[10] && !(await withholdSweepEvidence(request))
            ? [
                'sweep-usage',
                header[8]![0],
                header[10],
                capturedAt,
                entries
                  .filter(
                    (entry, i) =>
                      store.codec.options.model.partitions[i][3] === 'aggregate' &&
                      (entry[2] === 'available' || entry[2] === 'empty'),
                  )
                  .map((entry) => entry[1]),
              ]
            : undefined;
        let backend: WorkflowArtifactBackend | undefined;
        try {
          backend = await request.artifactBackend();
        } catch {
          /* outgoing provider unavailable */
        }
        if (
          !backend ||
          !backend.capabilities.supportsRawWorkerArchives ||
          !backend.capabilities.supportsRetentionDays
        ) {
          request.onWarning?.(
            'Worker publication abandoned: raw upload/retention backend unavailable.',
          );
          await captured.dispose();
          captured = undefined;
          await finish(['outcome', 'abandoned', null, null, null]);
          answer = { outcome: 'abandoned' };
        } else {
          owner = await timed(options, 'GC', () => GcSurvivorOwner.execute(captured!, options));
          captured = undefined;
          const archive = await timed(options, 'worker package construction', () =>
            freezeWorkerArtifact(
              backend,
              store,
              { survivors: owner!, incompleteUsage: !!overlayCapture, sweep },
              request.budget,
              options,
            ),
          );
          await attempt.guard();
          let receipt: Awaited<ReturnType<typeof uploadWorkerArtifact>> | undefined;
          try {
            receipt = await timed(
              options,
              'outgoing worker SDK save',
              () =>
                uploadWorkerArtifact(backend, archive, {
                  signal: attempt.signal,
                  retentionDays: attempt.handoff.header[5],
                }),
              () => 'confirmed',
              (e) =>
                e instanceof WorkerUploadUnconfirmed
                  ? 'abandoned/unconfirmed'
                  : options.signal?.aborted
                    ? 'cancelled'
                    : 'failed',
            );
          } catch (error) {
            if (!(error instanceof WorkerUploadUnconfirmed)) {
              throw error;
            }
            request.onWarning?.(error.message);
          }
          if (receipt) {
            await attempt.guard();
            await timed(
              { timing: request.timing, signal: request.cleanupSignal },
              'worker package retirement',
              () => archive.retireUploaded(),
            );
            await owner.dispose();
            owner = undefined;
            await finish([
              'outcome',
              'worker-uploaded',
              null,
              receipt.artifact.id,
              receipt.artifact.name,
            ]);
            answer = { outcome: 'worker-uploaded', name: receipt.artifact.name };
          } else {
            await owner.dispose();
            owner = undefined;
            await finish(['outcome', 'abandoned', null, null, null]);
            answer = { outcome: 'abandoned' };
          }
        }
      }
    }
  } catch (error) {
    failure = error;
  }
  if (failure !== undefined && seed && !seedSettled) {
    if (settledConsumers) {
      try {
        attempt.assert();
        await dependencyLayer!.retire(store, seed, request);
        seedSettled = true;
      } catch (cleanup) {
        failure = new AggregateError(
          [failure, cleanup],
          'Gradle seed retained at ' + dependencyLayer!.path(store, seed),
        );
      }
    }
    if (!seedSettled) {
      const message = 'Gradle seed retained at ' + dependencyLayer!.path(store, seed);
      try {
        request.onWarning?.(message);
      } catch (report) {
        failure = new AggregateError([failure, report], message);
      }
    }
  }
  try {
    await timed(request, 'cleanup and retirement', () =>
      settleNativeCleanup(
        [
          () => owner?.dispose(),
          () => captured?.dispose(),
          clearCapture,
          async () => {
            if (failure !== undefined && overlay && !overlayRetirementStarted && settledConsumers) {
              attempt.assert();
              await retireOverlay(store, overlay, request.overlayMount!);
              overlayRetired = true;
            }
          },
        ],
        failure,
      ),
    );
  } finally {
    try {
      if (failure !== undefined && overlay && !overlayRetired) {
        request.onWarning?.('OverlayFS state retained at ' + store.root.resolve(overlay[2]));
      }
    } finally {
      attempt.close();
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  return answer!;
}

/** Failed main may have exposed a live layer to later steps. Owning post settles it without capture or upload. */
export async function postFailedPrepareLayer(
  input: LifecycleOptions & {
    readonly anchor: InvocationAnchor;
    readonly advertisedInvocation: string;
    readonly removeHooks: () => Promise<void>;
    readonly onWarning: (message: string) => void;
  },
): Promise<void> {
  const opened = await OpenedInvocation.open(input.anchor, input.budget, input.cleanupSignal);
  if (opened.store.codec.options.invocation !== input.advertisedInvocation) {
    throw new Error('Failed-prepare layer advertisement differs from the owning invocation.');
  }
  const attempt = await PostAttempt.open(opened, input);
  const store = attempt.store,
    seed = attempt.handoff.header[12],
    overlay = attempt.handoff.header[13],
    dependencyLayer = attempt.layerLifecycle?.dependencyLayer;
  try {
    if (
      (!seed && !overlay) ||
      (seed && store.codec.options.role !== 'distributed-worker') ||
      store.codec.options.access !== 'writable'
    ) {
      throw new Error('Failed-prepare layer cleanup requires a frozen writable layer.');
    }
    if (attempt.state[4] === 'completed') {
      if (attempt.state[7]?.[1] !== 'abandoned') {
        throw new Error('Unexpected failed-prepare layer completion.');
      }
      return;
    }
    if (seed) {
      await dependencyLayer!.verify(store, seed);
    } else if (overlay && input.overlayMount) {
      await verifyOverlay(store, overlay, input.overlayMount);
    } else {
      throw new Error('OverlayFS mount driver unavailable in post.');
    }
    const gate = await ExclusiveWindow.establish(store, input.budget, {
      ...input,
      workerHandoff: attempt.handoff,
    });
    if (gate.status !== 'ready') {
      throw new Error('Failed-prepare consumers could not settle: ' + gate.message);
    }
    attempt.attachWindow(gate.window);
    await input.removeHooks();
    await attempt.guard();
    if (seed) {
      await dependencyLayer!.retire(store, seed, input);
    } else {
      await retireOverlay(store, overlay!, input.overlayMount!);
      for (const entry of attempt.handoff.entries) {
        if (entry[4]) {
          await MetadataSnapshot.retireHandoff(store, entry[4], input);
        }
      }
    }
    await attempt.finish(['outcome', 'abandoned', null, null, null]);
  } catch (error) {
    if (seed || overlay) {
      const message = seed
        ? 'Failed-prepare Gradle seed retained at ' + dependencyLayer!.path(store, seed)
        : 'Failed-prepare OverlayFS state retained at ' + store.root.resolve(overlay![2]);
      const errors = [error];
      try {
        input.onWarning(message);
      } catch (report) {
        errors.push(report);
      }
      throw new AggregateError(errors, message, { cause: error });
    }
    throw error;
  } finally {
    attempt.close();
  }
}

/**
 * A failed or unfinished build may have skipped work that reads dependencies, so its usage cannot
 * establish sweep coverage. The worker still publishes its changes. An unreadable outcome counts
 * as failed: deferring a sweep is cheaper than evicting entries that are still in use.
 */
async function withholdSweepEvidence(request: WorkerPostRequest): Promise<boolean> {
  let failed: boolean;
  try {
    failed = (await request.buildFailed?.()) ?? false;
  } catch {
    failed = true;
  }
  if (failed) {
    request.onWarning?.(
      'Sweep evidence withheld: a build in this job failed or did not finish, so its dependency usage may be incomplete. Its cache changes are still published.',
    );
  }
  return failed;
}
