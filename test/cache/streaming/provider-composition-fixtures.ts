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

import { gradleResolver } from './quiescence-fixture';
import { mkdtemp, rm, mkdir, writeFile, readFile, utimes } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import {
  runStreamingPrepare,
  STREAMING_INVOCATION_STATE,
} from '../../../src/phases/streaming/prepare';
import { encodeRecord } from '../../../src/cache/streaming/codec/encoding';
import { readWorkerArchive } from '../../../src/cache/streaming/worker/worker-codec';
import type { ResolvedModel } from '../../../src/cache/streaming/codec/model';
import { byteSource, FixtureMembership } from './protocol-fixtures';
import {
  runStreamingPost,
  type StreamingPostDependencies,
} from '../../../src/phases/streaming/post';
import {
  decodeInvocationAnchor,
  OpenedInvocation,
} from '../../../src/cache/streaming/lifecycle/invocation';
import { LifecycleHandoff } from '../../../src/cache/streaming/lifecycle/lifecycle-handoff';
import {
  decodeMetadataGeneration,
  metadataPartitionDecision,
} from '../../../src/cache/streaming/metadata/metadata-base-records';
import { recordKey } from '../../../src/cache/streaming/codec/native-records';
import { createTestRuntimeHost } from '../../support/github-test-runtime';
import { fixtureCi } from '../../support/ci-fixture';
import { readGradleActionInputs } from '../../../src/build-tool/gradle/config';
import { normalizeSharedActionConfig } from '../../../src/config/normalize';
import { nativeCacheBackend, cleanupBaseFixtures } from './base-fixtures';
import { memoryArtifacts } from './memory-artifact-fixture';
import type { BuildToolAdapter } from '../../../src/build-tool/types';
import { WorkingBudget } from '../../../src/cache/streaming/codec/working-budget';

// Shared fixtures for the provider-composition-*.test.ts files. Importing this module
// registers their cleanup hook.
const roots: string[] = [],
  budgets: WorkingBudget[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const budget of budgets.splice(0)) {
    expect(budget.retained).toBe(0);
  }
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
  await cleanupBaseFixtures();
});
export async function fixture(
  tool: 'maven' | 'gradle' = 'maven',
  inputs: Record<string, string> = {},
) {
  const root = await mkdtemp(path.resolve('build/streaming-provider-'));
  roots.push(root);
  const home = path.join(root, 'cache'),
    temp = path.join(root, 'temp');
  await mkdir(temp);
  const state = new Map<string, string>(),
    outputs = new Map<string, unknown>(),
    info = vi.fn(),
    warning = vi.fn();
  const host = createTestRuntimeHost({
    inputs,
    getState: (k) => state.get(k) ?? '',
    saveState: (k, v) => state.set(k, v),
    setOutput: (k, v) => outputs.set(k, v),
    info,
    warning,
  });
  const ci = { ...fixtureCi(root, 'A'), tempDirectory: temp, sourceRevision: 'rev-1' },
    config = normalizeSharedActionConfig(readGradleActionInputs(host), {
      phase: 'prepare',
      ciContext: ci,
      env: {},
    }),
    budget = new WorkingBudget();
  budgets.push(budget);
  const sdk = await nativeCacheBackend(),
    artifacts = memoryArtifacts(),
    provision = vi.fn(async () => ({ items: [], warnings: [], additionalOutputs: {} })),
    hooks = vi.fn(async () => {});
  const adapter: BuildToolAdapter = {
    getBuildToolId: () => tool,
    getCacheRoot: () => home,
    getBuiltInPartitionPresets: () => [
      {
        id: 'data',
        displayName: 'Data',
        description: '',
        defaultEnabled: true,
        relativeIncludeGlobs: ['data/**'],
        purgeableGlobs: ['data/runtime.lock'],
        relativeExcludeGlobs: [],
      },
    ],
    getHardCacheExcludeGlobs: () => ['.mammoth/**', 'init.d/**', '**/*.lock'],
    provision,
    installBuildHooks: hooks,
  };
  const deps = {
    providerId: 'github',
    runtimeHost: host,
    ciProvider: {
      context: ci,
      httpHeadersByHost: new Map(),
      executionUrls: { jobUrl: null, workflowRunUrl: null },
      createBootstrapDiagnosticsLines: () => [],
    },
    config,
    buildToolAdapterFactory: () => adapter,
    cacheBackend: async () => sdk.backend,
    artifactBackend: async () => artifacts.api,
    assertCurrent: (): undefined => {},
    budget,
    nonce: 'a'.repeat(32),
    lifecycle: gradleResolver({ inspect: async () => ({ remaining: false, uncertain: false }) }),
  };
  const loadReport = vi.fn(async () => ({
      anyBuildFailed: false,
      warnings: [],
      summaryLines: ['build report'],
      logLines: [],
      builds: [],
    })),
    removeHooks = vi.fn(async () => []),
    sink = {
      publishLogGroup: vi.fn(),
      publishSummary: vi.fn(async () => {}),
      replaceSummary: vi.fn(async () => {}),
    },
    backend = vi.fn(async () => sdk.backend);
  const post: StreamingPostDependencies = {
    runtimeHost: host,
    budget,
    assertCurrent: (): undefined => {},
    cacheBackend: backend,
    artifactBackend: async () => artifacts.api,
    removeHooks,
    loadReport,
    reportSink: async () => sink,
  };
  return {
    root,
    home,
    state,
    outputs,
    host,
    info,
    warning,
    ci,
    config,
    budget,
    sdk,
    artifacts,
    provision,
    hooks,
    deps,
    post,
    loadReport,
    removeHooks,
    backend,
    sink,
  };
}
export function captureLines(f: Awaited<ReturnType<typeof fixture>>) {
  return f.info.mock.calls
    .flat()
    .filter((line) => /^(?:Mammoth capture summary|data: captured=)/.test(line));
}

export async function restoreGeneration(
  f: Awaited<ReturnType<typeof fixture>>,
  key: string,
  model: ResolvedModel,
) {
  const saved = path.join(f.root, 'record.json');
  await f.sdk.backend.restoreCache([saved], key, [], { archiveRoot: f.root });
  return decodeMetadataGeneration(await readFile(saved), model, key);
}

export async function setGenerationSweepAt(
  f: Awaited<ReturnType<typeof fixture>>,
  key: string,
  model: ResolvedModel,
  timestamp: number,
) {
  const generation = await restoreGeneration(f, key, model);
  generation[12] = timestamp;
  generation[10] = metadataPartitionDecision(generation);
  generation[11] = recordKey(model.family, generation[5], generation[6], generation[10]);
  const saved = path.join(f.root, 'record.json');
  await writeFile(saved, encodeRecord(generation));
  await f.sdk.backend.saveCache([saved], generation[11], { archiveRoot: f.root });
  return generation;
}

export async function readUploadedWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  {
    context,
    model,
  }: { context: Parameters<typeof readWorkerArchive>[1]['context']; model: ResolvedModel },
  authorizedSnapshots: readonly string[] = [],
) {
  const archive = [...f.artifacts.objects.values()][0].bytes;
  return readWorkerArchive(byteSource(archive), {
    model,
    context,
    authorizedSnapshots,
    budget: f.budget,
    membership: new FixtureMembership(),
    async consumeFile({ body }) {
      for await (const chunk of body) {
        expect(Buffer.isBuffer(chunk)).toBe(true);
      }
    },
  });
}
export async function publishSweepBase(
  inputs: Record<string, string> = {},
  files: Record<string, string> = { 'data/inherited': 'base' },
  mtime?: Date,
) {
  const producer = await fixture('maven', inputs);
  const ready = await runStreamingPrepare(producer.deps);
  if (!('store' in ready)) {
    throw new Error('Expected a normal prepare.');
  }
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(producer.home, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
    if (mtime) {
      await utimes(file, mtime, mtime);
    }
  }
  const published = await runStreamingPost(producer.post);
  if (published.outcome !== 'published' || !published.key) {
    throw new Error('Expected a published generation.');
  }
  return { producer, key: published.key, model: ready.store.codec.options.model };
}

export async function preparedSweep(f: Awaited<ReturnType<typeof fixture>>) {
  const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (anchor[0] !== 'streaming-lifecycle') {
    throw new Error('Expected an owning prepare invocation.');
  }
  const opened = await OpenedInvocation.open(anchor, f.budget);
  const handoff = await LifecycleHandoff.read(opened.store, opened.state[6]!, { budget: f.budget });
  try {
    return { sweep: handoff.publisherSweep, key: handoff.header[8]?.[0], root: opened.store.root };
  } finally {
    handoff.close();
  }
}

export const layerArtifact = 'caches/modules-2/files-2.1/g/a/1/hash/a.jar';
export const layerMetadata = 'caches/modules-2/metadata-2.107/descriptors.bin';
export function layerAdapter(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    ...f.deps.buildToolAdapterFactory(),
    getBuiltInPartitionPresets: () => [
      {
        id: 'data',
        displayName: 'Artifacts',
        description: '',
        defaultEnabled: true,
        readOnlyLayer: true,
        relativeIncludeGlobs: ['caches/modules-2/files-2.1/**'],
        relativeExcludeGlobs: [],
      },
      {
        id: 'metadata',
        displayName: 'Metadata',
        description: '',
        defaultEnabled: true,
        readOnlyLayer: true,
        publication: 'single-writer' as const,
        relativeIncludeGlobs: ['caches/modules-2/metadata-*/**'],
        relativeExcludeGlobs: [],
      },
    ],
    provision: async () => ({
      ...(await f.provision()),
      items: [{ label: 'gradle-wrapper.properties', version: '9.9.2', wasDownloaded: false }],
    }),
  };
}
export const layerInputs = {
  'dependency-cache-layer': 'true',
  'cache-partitions': JSON.stringify([{ id: 'metadata', writer: 'writer' }]),
};

export async function warmLayerProvider(
  extra: Record<string, string> = {},
  sweepTime = Date.now() as number | null,
) {
  const producer = await fixture('gradle', layerInputs);
  const ready = await runStreamingPrepare({
    ...producer.deps,
    buildToolAdapterFactory: () => layerAdapter(producer),
  });
  for (const member of [layerArtifact, layerMetadata]) {
    await mkdir(path.dirname(producer.home + '/' + member), { recursive: true });
    await writeFile(producer.home + '/' + member, 'seed');
  }
  const published = await runStreamingPost({
    ...producer.post,
    lifecycle: producer.deps.lifecycle,
  });
  if (!('store' in ready) || published.outcome !== 'published' || !published.key) {
    throw new Error('Expected a published Gradle generation.');
  }
  const model = ready.store.codec.options.model;
  if (sweepTime !== null) {
    await setGenerationSweepAt(producer, published.key, model, sweepTime);
  }
  const worker = await fixture('gradle', {
    ...layerInputs,
    'job-mode': 'distributed-worker',
    ...extra,
  });
  const inspect = vi.fn(async () => ({ remaining: false, uncertain: false }));
  const dependencies = {
    ...worker.deps,
    cacheBackend: async () => producer.sdk.backend,
    buildToolAdapterFactory: () => layerAdapter(worker),
    lifecycle: gradleResolver({ inspect }),
  };
  return { producer, worker, dependencies, inspect, family: model.family };
}
