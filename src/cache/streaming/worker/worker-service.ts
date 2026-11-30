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
 * Worker transport service: freeze and upload this worker's archive, and on the aggregator
 * discover the newest admissible artifact per configured producer and download it.
 */

import type { TimingOptions } from '../../../util/timing';
import path from 'node:path';
import type {
  ArtifactLookupScope,
  WorkflowArtifactBackend,
  WorkflowArtifactDescriptor,
} from '../../../delta/backend';
import type { OwnedStore } from '../store/owned-store';
import { contextSchema, nameSchema, uintSchema, type Context } from '../codec/schema';
import { FrozenWorkerArchive } from './worker-package';
import type { WorkerSourceView } from './worker-walk';
import {
  rawWorkerBackend,
  workerSnapshotAuthorization,
  workerScope,
  workerDescriptor,
  workerDigest,
  workerArtifactPrefix,
  workerArtifactName,
  workerArtifactAttempt,
} from './worker-artifact-identity';
import { DownloadedWorkerArchive, type SelectedWorkerArtifact } from './worker-download';
import type { ResolvedModel } from '../codec/model';
import type { Value } from '../codec/encoding';
import { MATRIX_JOBS_DOCS_URL } from '../../../util/docs-links';
import type { WorkingBudget } from '../codec/working-budget';
export { DownloadedWorkerArchive } from './worker-download';
export { workerArtifactName, workerArtifactPrefix } from './worker-artifact-identity';
export interface WorkerRequest {
  readonly job: string;
  readonly required: boolean;
  readonly authorizedSnapshots: readonly string[];
}

/** Check backend support before creating the current operation’s immutable upload package. */
export async function freezeWorkerArtifact(
  backend: WorkflowArtifactBackend,
  store: OwnedStore,
  view: WorkerSourceView,
  budget: WorkingBudget,
  options: { readonly signal?: AbortSignal; readonly maxDirectoryEntries?: number } = {},
): Promise<FrozenWorkerArchive> {
  rawWorkerBackend(backend);
  const name = workerArtifactName(store.codec.options.model, store.codec.options.context, view);
  return FrozenWorkerArchive.package(store, view, name, budget, options);
}
/** Distinct unmatched producers in this family, and distinct other Mammoth families. */
export interface UnmatchedWorkerArtifacts {
  readonly producers: number;
  readonly otherFamilies: number;
}

// `<family>-w<producer hash>-a<attempt>-d<decision>.tar.gz`, see `workerArtifactName`.
const WORKER_ARTIFACT_NAME =
  /^(mammoth-s1-(?:gradle|maven)-[a-f0-9]{64})-w([a-f0-9]{64})-a[1-9][0-9]*-d[a-f0-9]{64}\.tar\.gz$/;

// Protocol: docs/dev/cache-protocol.md#worker-artifact-names-and-discovery.
// Eligibility/ambiguity follows delta/discovery.ts: greatest attempt <= selected
// execution attempt, optional ONLY when no candidate exists. A required producer is skipped
// the same way when missing producers are allowed. No legacy file/byte caps.
export async function discoverWorkerArtifacts(
  backend: WorkflowArtifactBackend,
  model: ResolvedModel,
  execution: Context,
  requests: readonly WorkerRequest[],
  options: {
    readonly timing?: TimingOptions['timing'];
    readonly scope?: ArtifactLookupScope;
    readonly signal?: AbortSignal;
    readonly allowMissingRequired?: boolean;
    /** Reports listed worker artifacts that no request matched; never affects selection. */
    readonly onUnmatched?: (unmatched: UnmatchedWorkerArtifacts) => void;
  } = {},
): Promise<readonly SelectedWorkerArtifact[]> {
  if (requests.length > 16) {
    throw new Error('Worker discovery producer admission exceeded.');
  }
  execution = Object.freeze(contextSchema.parse(execution)) as Context;
  requests = Object.freeze(
    requests.map((r) =>
      Object.freeze({
        ...r,
        authorizedSnapshots: workerSnapshotAuthorization(model, r.job, r.authorizedSnapshots),
      }),
    ),
  );
  if (requests.length > 16 || new Set(requests.map((r) => r.job)).size !== requests.length) {
    throw new Error('Worker discovery producer admission exceeded/duplicated.');
  }
  const scope = workerScope(options.scope, execution),
    signal = options.signal ?? new AbortController().signal;
  rawWorkerBackend(backend, scope);
  signal.throwIfAborted();
  const state = requests.map((request) => {
    nameSchema.parse(request.job);
    const context = [...execution] as Context;
    context[4] = request.job;
    return {
      request,
      context,
      prefix: workerArtifactPrefix(model, context),
      candidate: false,
      best: null as WorkflowArtifactDescriptor | null,
      attempt: 0,
      ambiguous: false,
    };
  });
  const artifacts = await backend.listArtifacts({ latest: false, scope });
  signal.throwIfAborted();
  const unmatchedProducers = new Set<string>(),
    otherFamilies = new Set<string>();
  for (const artifact of artifacts) {
    let matched = false;
    for (const s of state) {
      const attempt = workerArtifactAttempt(artifact.name, s.prefix);
      if (attempt === null) {
        continue;
      }
      matched = true;
      s.candidate = true;
      if (attempt > execution[5]) {
        continue;
      }
      if (attempt > s.attempt) {
        s.best = Object.freeze({ ...artifact });
        s.attempt = attempt;
        s.ambiguous = false;
      } else if (attempt === s.attempt) {
        s.ambiguous = true;
      }
    }
    const foreign = matched ? null : WORKER_ARTIFACT_NAME.exec(artifact.name);
    if (foreign) {
      if (foreign[1] === model.family) {
        unmatchedProducers.add(foreign[2]!);
      } else {
        otherFamilies.add(foreign[1]!);
      }
    }
  }
  if (unmatchedProducers.size || otherFamilies.size) {
    options.onUnmatched?.({
      producers: unmatchedProducers.size,
      otherFamilies: otherFamilies.size,
    });
  }
  const result: SelectedWorkerArtifact[] = [];
  for (const s of state) {
    if (!s.best) {
      if ((!s.request.required || options.allowMissingRequired) && !s.candidate) {
        continue;
      }
      throw new Error('Worker has no artifact at or before the selected attempt: ' + s.request.job);
    }
    if (s.ambiguous) {
      throw new Error(
        'Ambiguous raw worker artifacts for ' +
          s.request.job +
          ': several workers uploaded under this producer name in the same attempt. ' +
          'Matrix cells get distinct names from their matrix values unless they share an ' +
          'explicit `github-job-name`; give each cell its own name and list those names in ' +
          '`dependent-jobs`. See ' +
          MATRIX_JOBS_DOCS_URL,
      );
    }
    s.context[5] = s.attempt;
    result.push(
      Object.freeze({
        artifact: workerDescriptor(s.best),
        context: Object.freeze(s.context) as Context,
        authorizedSnapshots: s.request.authorizedSnapshots,
      }),
    );
  }
  return Object.freeze(result);
}
/** Worker downloads are latency bound; a few in flight hide that without contending for bandwidth. */
export const WORKER_DOWNLOAD_CONCURRENCY = 4;

/**
 * Acquire immutable native handles in selection order; caller retains them while producer-set
 * refs or retries need their Qs. On failure, every started download settles before cleanup.
 */
export async function acquireWorkerArtifacts(
  store: OwnedStore,
  backend: WorkflowArtifactBackend,
  selections: readonly SelectedWorkerArtifact[],
  options: {
    readonly timing?: TimingOptions['timing'];
    readonly scope?: ArtifactLookupScope;
    readonly signal?: AbortSignal;
  } = {},
): Promise<readonly DownloadedWorkerArchive[]> {
  if (selections.length > 16) {
    throw new Error('Worker acquisition admission exceeded.');
  }
  selections = Object.freeze(
    selections.map((s) =>
      Object.freeze({
        ...s,
        artifact: workerDescriptor(s.artifact),
        context: Object.freeze(contextSchema.parse(s.context)) as Context,
        authorizedSnapshots: workerSnapshotAuthorization(
          store.codec.options.model,
          s.context[4],
          s.authorizedSnapshots,
        ),
      }),
    ),
  );
  options = Object.freeze({
    ...options,
    scope: options.scope ? Object.freeze({ ...options.scope }) : undefined,
  });
  const downloads: (DownloadedWorkerArchive | undefined)[] = new Array(selections.length),
    errors: unknown[] = [];
  let next = 0;
  // Concurrent downloads would otherwise race to create their shared parent.
  if (selections.length > 1) {
    await store.makeParents(store.prefix + 'worker/placeholder');
  }
  async function drain(): Promise<void> {
    // The SDK has no cancellation hook, so no new download starts after the first failure.
    while (next < selections.length && errors.length === 0) {
      const index = next++;
      try {
        downloads[index] = await DownloadedWorkerArchive.download(
          store,
          backend,
          selections[index],
          options,
        );
      } catch (error) {
        errors.push(error);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(WORKER_DOWNLOAD_CONCURRENCY, selections.length) }, drain),
  );
  if (errors.length === 0) {
    return Object.freeze(downloads as DownloadedWorkerArchive[]);
  }
  const error = errors[0],
    settled = await Promise.allSettled(
      downloads.filter((d) => d !== undefined).map((d) => d.dispose()),
    ),
    failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length) {
    throw new AggregateError(
      [error, ...failed.map((r) => r.reason)],
      'Worker acquisition cleanup failed.',
      { cause: error },
    );
  }
  throw error;
}
export interface WorkerUploadReceipt {
  readonly artifact: Readonly<WorkflowArtifactDescriptor>;
  readonly receipt: Value;
}

/** Only SDK/direct-response failures use this type; local source/cleanup failures remain hard. */
export class WorkerUploadUnconfirmed extends Error {
  constructor(
    readonly retainedPath: string,
    hint?: string,
  ) {
    super(
      'Raw worker upload unconfirmed; retain immutable package at ' +
        retainedPath +
        (hint ? '. ' + hint : ''),
    );
  }
}
/** The artifact service answers 409 when the run already has an artifact with this name. */
function duplicateProducerHint(error: unknown): string | undefined {
  return error instanceof Error && /\(409\)/.test(error.message)
    ? 'The workflow run already has a worker artifact with this name, usually because matrix ' +
        'cells share an explicit `github-job-name`. Give each cell its own name and list those ' +
        'names in `dependent-jobs`. See ' +
        MATRIX_JOBS_DOCS_URL
    : undefined;
}
/** One direct attempt consumes ONLY the immutable package; no discovery or readback. */
export async function uploadWorkerArtifact(
  backend: WorkflowArtifactBackend,
  archive: FrozenWorkerArchive,
  options: {
    readonly retentionDays?: number;
    readonly timing?: TimingOptions['timing'];
    readonly scope?: ArtifactLookupScope;
    readonly signal?: AbortSignal;
  } = {},
): Promise<WorkerUploadReceipt> {
  options = Object.freeze({ ...options });
  const context = archive.summary.identity[4],
    scope = workerScope(options.scope, context),
    signal = options.signal ?? new AbortController().signal;
  rawWorkerBackend(backend, scope);
  if (options.retentionDays !== undefined) {
    uintSchema.parse(options.retentionDays);
    if (!backend.capabilities.supportsRetentionDays) {
      throw new Error('Worker backend lacks requested retention support.');
    }
  }
  if (
    workerArtifactAttempt(
      archive.name,
      workerArtifactPrefix(archive.store.codec.options.model, context),
    ) !== context[5]
  ) {
    throw new Error('Frozen raw archive has noncanonical producer naming.');
  }
  await archive.assertStable(signal);
  const file = archive.file,
    root = path.dirname(file);
  archive.claimUpload();
  let artifact: Readonly<WorkflowArtifactDescriptor>;
  try {
    const response = await backend.uploadArtifact(archive.name, [file], root, {
      skipArchive: true,
      compressionLevel: 0,
      ...(options.retentionDays === undefined ? {} : { retentionDays: options.retentionDays }),
    });
    artifact = workerDescriptor(response, archive.name);
    if (
      artifact.size !== archive.bytes ||
      (workerDigest(artifact.digest) !== null && workerDigest(artifact.digest) !== archive.sha)
    ) {
      throw new Error('Worker service size/digest differs from frozen package.');
    }
  } catch (error) {
    // SDK rejection does not expose closure of inaccessible readers. Keep this exact package.
    archive.settleUpload(false);
    throw new WorkerUploadUnconfirmed(file, duplicateProducerHint(error));
  }
  signal.throwIfAborted();
  await archive.assertStable(signal);
  archive.settleUpload(true);
  return Object.freeze({
    artifact: artifact,
    receipt: Object.freeze(['artifact-receipt', String(artifact.id), artifact.name, archive.sha]),
  });
}
