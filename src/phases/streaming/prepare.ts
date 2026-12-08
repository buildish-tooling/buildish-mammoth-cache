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
 * Provider-neutral prepare phase (`runStreamingPrepare`).
 *
 * Order of work:
 * 1. `prepare-only` jobs only look up the current base generation to emit
 *    `dependency-gc-due`, in a throwaway scratch root, and return.
 * 2. Claim the single-run guard; a failure after the claim records
 *    `JOB_PREPARE_FAILED_STATE` so post publishes nothing.
 * 3. With caching disabled: reconcile leftovers, save a `streaming-disabled` anchor,
 *    provision the build tool and install hooks.
 * 4. Otherwise hand the resolved model, cache `Context` and policy to
 *    `cache/streaming/prepare.ts`, which restores, merges workers, provisions and installs
 *    capture hooks, then saves the anchor through `saveAnchor`.
 * 5. Emit outputs and the summary, and only then advertise a Gradle dependency seed or
 *    OverlayFS activation through state, outputs (`gradle-ro-dep-cache`,
 *    `overlay-fs-active=true`) and `GRADLE_RO_DEP_CACHE`. The
 *    advertisement/activation markers let post tell a fully activated layer from one that
 *    was interrupted midway.
 *
 * Protocol: `docs/dev/cache-lifecycle-protocol.md#provider-composition-and-activation-boundary`.
 */

import { timed } from '../../util/timing';
import { hostTiming } from '../../host/timing';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCachePartitions } from '../../cache/model';
import { resolveCacheModel, lineageId, invocationId } from '../../cache/streaming/codec/model';
import { lineagePrefix } from '../../cache/streaming/codec/native-records';
import { contextSchema } from '../../cache/streaming/codec/schema';
import {
  prepareStreaming,
  type SnapshotFallback,
  type StreamingPrepareResult,
  type WorkerDiscoveryReport,
} from '../../cache/streaming/prepare';
import { createHtmlLink, escapeSummaryText } from '../../util/html';
import { SELF_HOSTED_RUNNERS_DOCS_URL } from '../../util/docs-links';
import { dependencyGcSchedule } from '../../cache/streaming/lifecycle/dependency-gc-schedule';
import { MetadataBaseRestore } from '../../cache/streaming/metadata/metadata-base-restore';
import type { MetadataGeneration } from '../../cache/streaming/metadata/metadata-base-records';
import { LocalCodec } from '../../cache/streaming/store/local-schema';
import { OwnedStore } from '../../cache/streaming/store/owned-store';
import { NativeRoot } from '../../cache/streaming/native/native';
import {
  CACHE_METADATA_DIRECTORY,
  CACHE_METADATA_VERSION_DIRECTORY,
} from '../../cache/metadata-paths';
import { reconcileDisabledRoot } from '../../cache/streaming/passive-lifecycle';
import {
  disabledInvocationAnchor,
  encodeInvocationAnchor,
} from '../../cache/streaming/lifecycle/invocation';
import {
  claimSingleRunPrepareExecution,
  JOB_PREPARE_FAILED_STATE,
} from '../../guard/job-single-run';
import type { LifecycleOptions } from '../../cache/streaming/lifecycle/lifecycle-options';
import type { BuildToolAdapter, BuildToolProvisioning } from '../../build-tool/types';
import type { CiJobContext, CiPlatformAdapter } from '../../ci';
import type { NormalizedActionConfig } from '../../config/types';
import type {
  HostStateStore,
  HostOutputSink,
  HostReporter,
  HostEnvironment,
  ReportSink,
} from '../../host/types';
import type { BaseCacheBackend } from '../../cache/backend';
import type { WorkflowArtifactBackend } from '../../delta/backend';

import {
  STREAMING_INVOCATION_STATE,
  STREAMING_LAYER_ADVERTISEMENT_STATE,
  STREAMING_LAYER_ACTIVATED_STATE,
} from './state';
import { WorkingBudget } from '../../cache/streaming/codec/working-budget';
export { STREAMING_INVOCATION_STATE } from './state';
/** Everything prepare needs from the provider entry point; backends are created lazily. */
export interface StreamingPrepareDependencies extends Omit<LifecycleOptions, 'budget'> {
  readonly budget?: WorkingBudget;
  readonly providerId: string;
  readonly runtimeHost: HostStateStore & HostOutputSink & HostReporter & HostEnvironment;
  readonly ciProvider: CiPlatformAdapter;
  readonly config: NormalizedActionConfig;
  readonly buildToolAdapterFactory: () => BuildToolAdapter;
  readonly cacheBackend: (operationRoot?: string) => Promise<BaseCacheBackend>;
  readonly artifactBackend: () => Promise<WorkflowArtifactBackend>;
  readonly nonce?: string;
  readonly now?: () => number;
  readonly reportSink?: () => Promise<ReportSink>;
}

function cacheModel(adapter: BuildToolAdapter, config: NormalizedActionConfig) {
  const hard = adapter.getHardCacheExcludeGlobs();
  return resolveCacheModel(
    {
      buildToolId: adapter.getBuildToolId(),
      hardCacheExcludeGlobs: hard,
      partitions: createCachePartitions(
        config.cachePartitions,
        adapter.getBuiltInPartitionPresets(),
        hard,
      ),
      dependencyCacheLayer: config.dependencyCacheLayer,
    },
    config.cacheKeyPrefix,
    config.cacheSchemaVersions[adapter.getBuildToolId()],
  );
}

function sweepOutputs(d: StreamingPrepareDependencies, generation: MetadataGeneration | undefined) {
  const { due } = dependencyGcSchedule(d.config, generation, (d.now ?? Date.now)());
  d.runtimeHost.setOutput('dependency-gc-due', due);
}

async function checkGeneration(d: StreamingPrepareDependencies) {
  if (!d.config.cacheEnabled || !d.config.cleanupEnabled || d.config.cacheGcMode === 'off') {
    sweepOutputs(d, undefined);
    return { outcome: 'generation-checked' as const };
  }
  const adapter = d.buildToolAdapterFactory();
  const ci = d.ciProvider.context;
  const context = cacheContext(d, adapter.getBuildToolId());
  const codec = new LocalCodec({
    model: cacheModel(adapter, d.config),
    context,
    invocation: invocationId(context, d.nonce ?? randomBytes(16).toString('hex')),
    role: 'standalone',
    access: 'read-only',
  });
  const scratch = await NativeRoot.bind(
    await mkdtemp(join(ci.tempDirectory ?? tmpdir(), 'mammoth-generation-')),
  );
  const root = join(scratch.path, 'root');
  await mkdir(root);
  const store = await OwnedStore.bind(root, codec);
  const warnLookupError = (error: unknown) =>
    d.runtimeHost.warning(
      'Unable to check the cache generation for periodic GC: ' +
        (error instanceof Error ? error.message : String(error)),
    );
  let backend: BaseCacheBackend | undefined;
  try {
    backend = await d.cacheBackend(root);
  } catch (error) {
    warnLookupError(error);
  }
  const generation =
    backend &&
    (await MetadataBaseRestore.lookupGeneration(
      store,
      backend,
      {
        currentRef: ci.resolvedRefName,
        baseRef: ci.baseRefName ?? undefined,
        defaultRef: ci.defaultBranch,
      },
      { ...d, budget: d.budget ?? new WorkingBudget() },
      warnLookupError,
    ));
  await scratch.verifyRoot(true);
  for (const relative of [
    store.prefix + 'base',
    store.prefix.slice(0, -1),
    CACHE_METADATA_VERSION_DIRECTORY,
    CACHE_METADATA_DIRECTORY,
  ]) {
    if (await store.root.stat(relative)) {
      await rmdir(store.root.resolve(relative));
    }
  }
  await store.root.verifyRoot(true);
  await rmdir(root);
  await rmdir(scratch.path);
  d.signal?.throwIfAborted();
  sweepOutputs(d, generation);
  return { outcome: 'generation-checked' as const };
}

/**
 * Cache `Context` tuple: `[provider, repository, workflow, runId, job, runAttempt,
 * sourceRevision, buildTool]` (`cache/streaming/schema.ts`).
 */
function cacheContext(
  d: StreamingPrepareDependencies,
  tool: ReturnType<BuildToolAdapter['getBuildToolId']>,
) {
  const ci = d.ciProvider.context;
  return contextSchema.parse([
    d.providerId,
    ci.repository,
    ci.workflowName,
    String(ci.runId ?? ''),
    ci.jobName,
    ci.runAttempt,
    ci.sourceRevision,
    tool,
  ]);
}

// Protocol: docs/dev/cache-lifecycle-protocol.md#provider-composition-and-activation-boundary.
// Action prepare composition. Never calls legacy bootstrap, snapshots or cutoff inventory.
async function runStreamingPrepareImpl(d: StreamingPrepareDependencies) {
  const config = d.config;
  if (config.jobMode === 'prepare-only') {
    return checkGeneration(d);
  }
  const host = d.runtimeHost,
    ci = d.ciProvider.context,
    claim = await claimSingleRunPrepareExecution({ ciContext: ci, saveState: host.saveState });
  if (!claim.accepted) {
    throw new Error(claim.message);
  }
  let layerPreparation: StreamingPrepareResult | undefined;
  try {
    const adapter = d.buildToolAdapterFactory(),
      tool = adapter.getBuildToolId(),
      context = cacheContext(d, tool),
      budget = d.budget ?? new WorkingBudget(),
      options = { ...d, budget },
      root = adapter.getCacheRoot();
    let provisioning: BuildToolProvisioning | undefined;
    const provision = async () => {
      provisioning = await adapter.provision({
        workspace: ci.workspace,
        httpHeadersByHost: d.ciProvider.httpHeadersByHost,
        logRetry: host.warning,
      });
    };
    if (!config.cacheEnabled) {
      await reconcileDisabledRoot(root, options);
      host.saveState(
        STREAMING_INVOCATION_STATE,
        encodeInvocationAnchor(disabledInvocationAnchor(context, root, ci.tempDirectory)),
      );
      await provision();
      await adapter.installBuildHooks(ci);
      for (const warning of provisioning!.warnings) {
        host.warning(warning);
      }
      for (const [key, value] of Object.entries(provisioning!.additionalOutputs)) {
        host.setOutput(key, value);
      }
      outputs(host, config, null, null, 0, '', false);
      sweepOutputs(d, undefined);
      await prepareSummary(d, 'disabled');
      if (tool === 'gradle') {
        host.setOutput('gradle-ro-dep-cache', '');
      }
      return { outcome: 'disabled' as const };
    }
    const model = cacheModel(adapter, config),
      notices: string[] = [],
      topology: Topology = {
        discovery: null,
        missing: [],
        fallbacks: [],
        results: ci.upstreamJobResults ?? null,
      };
    const result = await prepareStreaming({
      ...options,
      maxDirectoryEntries: config.cacheMaxDirectoryEntries,
      root,
      model,
      context,
      nonce: d.nonce ?? randomBytes(16).toString('hex'),
      policy: {
        role: config.jobMode,
        access: config.readOnly ? 'read-only' : 'writable',
        restoreCleanup: config.cleanupEnabled ? config.restoreCleanupMode : 'none',
        gcAgeMs:
          config.cleanupEnabled && config.cacheGcMode === 'timestamp'
            ? Math.ceil(config.cacheGcOlderThanDays * 86400000)
            : null,
        ordinaryPolicy: config.allowDuplicateDependentDeltaPaths ? 'newer-mtime' : 'strict',
        ordinaryOrder: config.jobMode === 'distributed-aggregator' ? config.dependentJobs : [],
      },
      currentRef: ci.resolvedRefName,
      baseRef: ci.baseRefName ?? undefined,
      defaultRef: ci.defaultBranch,
      captureTempDirectory: ci.tempDirectory,
      artifactRetentionDays: config.workerArtifactRetentionDays,
      cleanupEnabled: config.cleanupEnabled,
      dependencyGc: config,
      now: d.now,
      onWorkerWarnings: (warnings) => {
        if (warnings.count) {
          host.warning(
            `Worker merge selected winners for ${warnings.count} differing contributions.`,
          );
          for (const detail of warnings.details) {
            host.warning(detail);
          }
        }
      },
      allowMissingDependentJobs: config.allowMissingDependentJobs,
      onWorkerDiscovery: (report) => {
        topology.discovery = report;
        const notice = unmatchedProducersNotice(report);
        if (notice) {
          host.warning(notice);
          notices.push(notice);
        }
      },
      onSnapshotFallbacks: (fallbacks) => {
        topology.fallbacks = fallbacks;
        for (const notice of fallbacks.map(snapshotFallbackNotice)) {
          host.warning(notice);
          notices.push(notice);
        }
      },
      onMissingDependentJobs: (jobs) => {
        topology.missing = jobs;
        const described = jobs.map((job) => {
          const reason = missingReason(topology.results, job);
          return reason ? `${job} (${reason})` : job;
        });
        host.warning(
          `Dependent jobs without a worker artifact: ${described.join(', ')}. The available workers are merged, but this run cannot reach full sweep coverage.`,
        );
        for (const notice of missingJobNotices(topology.results, jobs)) {
          host.warning(notice);
          notices.push(notice);
        }
      },
      onWorkerGenerationMismatch: (job) =>
        host.warning(
          `Worker '${job}' observed a different cache generation. Its usage does not qualify for periodic GC.`,
        ),
      saveAnchor: (raw) => host.saveState(STREAMING_INVOCATION_STATE, raw),
      cacheBackend: d.cacheBackend,
      artifactBackend: d.artifactBackend,
      provision,
      existingDependencyLayer: host.getEnvironmentVariable('GRADLE_RO_DEP_CACHE'),
      overlayFs: config.overlayFs,
      hasWrapper: () => !!provisioning?.items.length,
      installHooks: async (store, lifecycle, layered) => {
        await lifecycle.prepareCapture(store, ci, () => adapter.installBuildHooks(ci), layered);
      },
    });
    layerPreparation = result;
    if (result.overlay) {
      host.saveState(STREAMING_LAYER_ADVERTISEMENT_STATE, result.store.codec.options.invocation);
      host.info('OverlayFS is active at ' + result.store.root.resolve(result.overlay[10]) + '.');
    }
    for (const warning of provisioning?.warnings ?? []) {
      host.warning(warning);
    }
    const writerNotice = unassignedWriterNotice(config, model.partitions);
    if (writerNotice) {
      host.warning(writerNotice);
      notices.push(writerNotice);
    }
    for (const [key, value] of Object.entries(provisioning?.additionalOutputs ?? {})) {
      host.setOutput(key, value);
    }
    outputs(
      host,
      config,
      model.family,
      result.restoredKey,
      result.workerCount,
      lineagePrefix(model.family, lineageId(ci.resolvedRefName)),
      config.dependentJobs.length > 0 ||
        model.partitions.some(
          (p) => p[3] === 'single-writer' && p[4] !== null && p[4] !== context[4],
        ),
      result.restoreStatus,
    );
    host.setOutput('dependency-gc-due', result.dependencyGc!.due);
    await prepareSummary(d, result.restoreStatus, [
      ...topologyLines(config, model, context[4], `${ci.runnerOs}/${ci.runnerArch}`, topology),
      ...notices.map((notice) => '- Warning: ' + escapeSummaryText(notice)),
    ]);
    if (tool === 'gradle' && !result.dependencyLayer) {
      host.setOutput('gradle-ro-dep-cache', '');
    }
    return result;
  } catch (error) {
    const failure = layerPreparation?.dependencyLayer
      ? await cleanupFailedLayer(d, layerPreparation, false, error)
      : error;
    host.saveState(JOB_PREPARE_FAILED_STATE, 'true');
    throw failure;
  }
}
function outputs(
  host: HostOutputSink,
  config: NormalizedActionConfig,
  family: string | null,
  key: string | null,
  workers: number,
  lineage = '',
  requests = false,
  restoreStatus = '',
) {
  const values = {
    'cache-family-key': family ?? '',
    'cache-lineage-prefix': lineage,
    'base-cache-restore-status': restoreStatus,
    'restored-cache-key': key ?? '',
    'job-mode': config.jobMode,
    'read-only': String(config.readOnly),
    'dependent-delta-status':
      config.jobMode === 'distributed-aggregator' && requests
        ? config.readOnly
          ? 'skipped-read-only'
          : 'applied'
        : 'not-configured',
    'dependent-delta-artifact-count': String(workers),
    // Activation in runStreamingPrepare replaces this once an OverlayFS mount is activated.
    'overlay-fs-active': 'false',
  };
  for (const [name, value] of Object.entries(values)) {
    host.setOutput(name, value);
  }
}

/**
 * A writable aggregator owns every single-writer partition without a configured writer. It runs
 * no build in the documented topology, so those snapshots would silently stop advancing.
 */
function unassignedWriterNotice(
  config: NormalizedActionConfig,
  partitions: ReturnType<typeof cacheModel>['partitions'],
): string | undefined {
  if (config.jobMode !== 'distributed-aggregator' || config.readOnly) {
    return undefined;
  }
  const ids = partitions.filter((p) => p[3] === 'single-writer' && p[4] === null).map((p) => p[0]);
  if (!ids.length) {
    return undefined;
  }
  const example = config.dependentJobs[0] ?? '<worker job>';
  return (
    `No writer is configured for single-writer partition${ids.length > 1 ? 's' : ''} ` +
    `${ids.join(', ')}. This aggregator publishes its own snapshot, which changes only if this ` +
    "job runs the build tool itself; workers' updates are not published. " +
    `Set the same "writer" (for example "${example}") on the cache-partitions entry in every job.`
  );
}

function snapshotFallbackNotice(f: SnapshotFallback): string {
  return (
    `Writer '${f.writer}' contributed no snapshot for single-writer partition '${f.partition}'. ` +
    (f.previous
      ? 'The previous snapshot is published unchanged.'
      : 'No previous snapshot exists, so the partition stays empty.')
  );
}

/** What an aggregator's prepare observed about its producers, for the job summary. */
interface Topology {
  discovery: WorkerDiscoveryReport | null;
  missing: readonly string[];
  fallbacks: readonly SnapshotFallback[];
  /** Results of the jobs in `needs`, when the workflow passes `github-needs`. */
  results: Readonly<Record<string, string>> | null;
}

/**
 * The `needs` entry a producer name belongs to: the job ID itself, or the longest job ID that
 * starts the name followed by `-`, as for derived matrix cell names.
 */
function upstreamResult(
  results: Readonly<Record<string, string>> | null,
  name: string,
): string | undefined {
  if (!results) {
    return undefined;
  }
  if (Object.hasOwn(results, name)) {
    return results[name];
  }
  const job = Object.keys(results)
    .filter((id) => name.startsWith(id + '-'))
    .sort((a, b) => b.length - a.length)[0];
  return job === undefined ? undefined : results[job];
}

function missingReason(
  results: Readonly<Record<string, string>> | null,
  name: string,
): string | undefined {
  if (!results) {
    return undefined;
  }
  const result = upstreamResult(results, name);
  switch (result) {
    case undefined:
      return 'not in needs';
    case 'success':
      return 'succeeded without an artifact';
    case 'failure':
      return 'failed';
    default:
      return result;
  }
}

/** Missing jobs whose cause is a setup mistake rather than a skipped or failed job. */
function missingJobNotices(
  results: Readonly<Record<string, string>> | null,
  jobs: readonly string[],
): string[] {
  if (!results) {
    return [];
  }
  const notices: string[] = [];
  const silent = jobs.filter((job) => upstreamResult(results, job) === 'success');
  if (silent.length) {
    notices.push(
      `Dependent job${silent.length > 1 ? 's' : ''} ${silent.join(', ')} succeeded but uploaded no ` +
        'worker artifact. Check that the job runs Mammoth with job-mode: distributed-worker and ' +
        'that its producer name matches dependent-jobs.',
    );
  }
  const outside = jobs.filter((job) => upstreamResult(results, job) === undefined);
  if (outside.length) {
    notices.push(
      `Dependent jobs not in needs: ${outside.join(', ')}. The aggregator may start before ` +
        'they upload. Add each job to needs, or start its producer name with its job ID.',
    );
  }
  return notices;
}

function unmatchedProducersNotice(report: WorkerDiscoveryReport): string | undefined {
  const producers = report.unmatched?.producers ?? 0;
  if (!producers) {
    return undefined;
  }
  return (
    `${producers} worker producer${producers > 1 ? 's' : ''} in this cache family uploaded ` +
    'artifacts that match no requested job, so they were not merged. Check that dependent-jobs ' +
    "lists every worker, using each matrix cell's producer name."
  );
}

const code = (text: string) => '<code>' + escapeSummaryText(text) + '</code>';

/** Identities users must align across jobs, and what an aggregator merged. */
function topologyLines(
  config: NormalizedActionConfig,
  model: ReturnType<typeof cacheModel>,
  producer: string,
  runner: string,
  topology: Topology,
): string[] {
  const aggregator = config.jobMode === 'distributed-aggregator' && !config.readOnly;
  // The runner shows when one cache family mixes platforms; worker artifacts do not record it.
  const lines = [
    '',
    `- Producer: ${code(producer)} (${escapeSummaryText(runner)})`,
    `- Cache family: ${code(model.family)}`,
  ];
  for (const p of model.partitions.filter((p) => p[3] === 'single-writer')) {
    const writer = p[4],
      fallback = topology.fallbacks.find((f) => f.partition === p[0]);
    const source = config.readOnly
      ? writer === null
        ? 'no writer configured'
        : `writer ${code(writer)}`
      : config.jobMode === 'standalone'
        ? 'published by this job'
        : writer === producer
          ? aggregator
            ? "this aggregator's own snapshot (named writer)"
            : 'this job uploads its snapshot (named writer)'
          : writer === null
            ? aggregator
              ? "this aggregator's own snapshot (no writer configured)"
              : 'published by the aggregator (no writer configured)'
            : fallback
              ? fallback.previous
                ? `previous snapshot kept (writer ${code(writer)} absent)`
                : `empty (writer ${code(writer)} absent, no previous snapshot)`
              : aggregator
                ? `snapshot from ${code(writer)}`
                : `written by ${code(writer)}`;
    lines.push(`- Partition ${code(p[0])}: ${source}`);
  }
  if (aggregator) {
    const discovery = topology.discovery;
    lines.push(
      discovery === null
        ? '- Merged workers: none requested (dependent-jobs is empty)'
        : '- Merged workers: ' +
            (discovery.selected.length
              ? discovery.selected.map((s) => `${code(s.job)} (attempt ${s.attempt})`).join(', ')
              : 'none'),
    );
    if (topology.missing.length) {
      lines.push(
        '- Listed but missing: ' +
          topology.missing
            .map((job) => {
              const reason = missingReason(topology.results, job);
              return reason ? `${code(job)} (${reason})` : code(job);
            })
            .join(', '),
      );
    }
    if (topology.results === null) {
      lines.push(
        `- Job results: not passed; set ${code('github-needs: ${{ toJSON(needs) }}')} ` +
          'to explain missing workers',
      );
    } else {
      const outside = config.dependentJobs.filter(
        (job) => upstreamResult(topology.results, job) === undefined,
      );
      if (outside.length) {
        lines.push('- Listed but not in needs: ' + outside.map(code).join(', '));
      }
    }
    const others = discovery?.unmatched?.otherFamilies ?? 0;
    if (others) {
      lines.push(
        `- Not considered: worker artifacts from ${others} other Mammoth cache ` +
          `famil${others > 1 ? 'ies' : 'y'} in this run`,
      );
    }
  }
  return lines;
}

async function prepareSummary(
  d: StreamingPrepareDependencies,
  outcome: string,
  details: readonly string[] = [],
) {
  const assert = () => {
    d.signal?.throwIfAborted();
    if (d.assertCurrent() !== undefined) {
      throw new Error('Lifecycle assertion must be synchronous.');
    }
  };
  assert();
  const sink = await d.reportSink?.();
  assert();
  await sink?.publishSummary([
    '## Mammoth cache prepare',
    `Mode: ${d.config.jobMode}; read-only: ${d.config.readOnly}.`,
    `Base cache: ${outcome}.`,
    ...details,
    ...selfHostedPullRequestNote(d.ciProvider.context),
  ]);
  assert();
}

/**
 * Read-only mode keeps a pull-request build from saving the shared cache, but a persistent
 * self-hosted runner keeps its workspace and build-tool state for later jobs.
 */
function selfHostedPullRequestNote(ci: CiJobContext): string[] {
  return ci.isPullRequest && ci.selfHostedRunner
    ? [
        '- Note: this pull-request build runs on a self-hosted runner. Unless the runner is ' +
          'ephemeral or dedicated to untrusted builds, state left in the workspace or the build ' +
          'tool home is visible to later jobs. ' +
          createHtmlLink(SELF_HOSTED_RUNNERS_DOCS_URL, 'Runner isolation guidance'),
      ]
    : [];
}

/**
 * Settles a dependency seed after a failed prepare. Before advertisement the seed is retired
 * here; once advertised, later steps may already use it, so it is kept for the owning post
 * and only reported. Returns the error to rethrow, aggregated with any cleanup failure.
 */
async function cleanupFailedLayer(
  d: StreamingPrepareDependencies,
  prepared: StreamingPrepareResult,
  advertised: boolean,
  e: unknown,
): Promise<unknown> {
  if (!prepared.dependencyLayer) {
    return e;
  }
  const { store, dependencyLayer: seed } = prepared;
  const layer = prepared.lifecycle.dependencyLayer!;
  const options = {
    ...d,
    budget: d.budget ?? new WorkingBudget(),
    signal: d.cleanupSignal ?? new AbortController().signal,
  };
  if (advertised) {
    // Later always()/continue-on-error steps may still consume either successful host write.
    try {
      d.runtimeHost.warning(
        'Prepare failed; advertised Gradle seed and hooks retained until owning post at ' +
          layer.path(store, seed),
      );
    } catch (report) {
      return new AggregateError(
        [e, report],
        'Advertised Gradle seed retained until owning post at ' + layer.path(store, seed),
      );
    }
    return e;
  }
  try {
    await layer.retire(store, seed, options);
  } catch (cleanup) {
    const message = 'Prepare failed; Gradle seed retained at ' + layer.path(store, seed);
    const errors = [e, cleanup];
    try {
      d.runtimeHost.warning(message);
    } catch (report) {
      errors.push(report);
    }
    e = new AggregateError(errors, message);
  }

  return e;
}

/** Runs prepare with timing; see the file header for the sequence and failure handling. */
export async function runStreamingPrepare(input: StreamingPrepareDependencies) {
  const d = { ...input, timing: input.timing ?? hostTiming(input.runtimeHost) };
  let prepared: Awaited<ReturnType<typeof runStreamingPrepareImpl>> | undefined,
    advertised = false;
  try {
    const result = await timed(
      d,
      'preparation',
      async () => {
        prepared = await runStreamingPrepareImpl(d);
        return prepared;
      },
      (result) => ('restoreStatus' in result ? result.restoreStatus : result.outcome),
    );
    // Host output/environment are the last operations, after all failure-prone reporting.
    if ('dependencyLayer' in result && result.dependencyLayer) {
      const path = result.lifecycle.dependencyLayer!.path(result.store, result.dependencyLayer);
      const assertActivation = () => {
        d.signal?.throwIfAborted();
        if (d.assertCurrent() !== undefined) {
          throw new Error('Layer activation lifetime assertion must be synchronous.');
        }
      };
      assertActivation();
      d.runtimeHost.saveState(
        STREAMING_LAYER_ADVERTISEMENT_STATE,
        result.store.codec.options.invocation,
      );
      advertised = true;
      d.runtimeHost.setOutput('gradle-ro-dep-cache', path);
      assertActivation();
      if (d.config.exportLayerEnvironment) {
        d.runtimeHost.exportEnvironmentVariable('GRADLE_RO_DEP_CACHE', path);
      }
      assertActivation();
      d.runtimeHost.saveState(
        STREAMING_LAYER_ACTIVATED_STATE,
        result.store.codec.options.invocation,
      );
    } else if ('overlay' in result && result.overlay) {
      d.signal?.throwIfAborted();
      if (d.assertCurrent() !== undefined) {
        throw new Error('OverlayFS activation lifetime assertion must be synchronous.');
      }
      d.runtimeHost.setOutput('overlay-fs-active', 'true');
      d.runtimeHost.saveState(
        STREAMING_LAYER_ACTIVATED_STATE,
        result.store.codec.options.invocation,
      );
    }
    return result;
  } catch (error) {
    const failure =
      prepared && 'dependencyLayer' in prepared && prepared.dependencyLayer
        ? await cleanupFailedLayer(d, prepared, advertised, error)
        : error;
    if (prepared) {
      d.runtimeHost.saveState(JOB_PREPARE_FAILED_STATE, 'true');
    }
    throw failure;
  }
}
