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

import { mkdir, writeFile, readFile, utimes, readdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  runStreamingPrepare,
  STREAMING_INVOCATION_STATE,
} from '../../../src/phases/streaming/prepare';
import {
  STREAMING_LAYER_ADVERTISEMENT_STATE,
  STREAMING_LAYER_ACTIVATED_STATE,
} from '../../../src/phases/streaming/state';
import * as observationCapture from '../../../src/cache/streaming/observation/observation-capture';
import { runStreamingPost } from '../../../src/phases/streaming/post';
import {
  decodeInvocationAnchor,
  OpenedInvocation,
} from '../../../src/cache/streaming/lifecycle/invocation';
import { cleanupGradleBuildResultCapture } from '../../../src/build-tool/gradle/build-results';
import { INIT_SCRIPT_FILE_NAME } from '../../../src/build-tool/gradle/build-result-capture-scripts';
import { JOB_PREPARE_FAILED_STATE } from '../../../src/guard/job-single-run';
import {
  fixture,
  restoreGeneration,
  readUploadedWorker,
  preparedSweep,
  layerArtifact,
  layerMetadata,
  layerAdapter,
  layerInputs,
  warmLayerProvider,
} from './provider-composition-fixtures';

it('sweeps a Gradle seed-eligible aggregate and preserves the authoritative metadata snapshot', async () => {
  const inputs = {
    ...layerInputs,
    'cache-partitions': JSON.stringify([{ id: 'metadata', writer: 'A' }]),
  };
  const producer = await fixture('gradle', inputs);
  const prepare = (f: typeof producer) =>
    runStreamingPrepare({
      ...f.deps,
      buildToolAdapterFactory: () => layerAdapter(f),
      cacheBackend: async () => producer.sdk.backend,
      now: () => Date.now() + 1000,
    });
  const post = (f: typeof producer) =>
    runStreamingPost({
      ...f.post,
      lifecycle: f.deps.lifecycle,
      cacheBackend: async () => producer.sdk.backend,
    });
  const initial = await prepare(producer);
  if (!('store' in initial)) {
    throw new Error('Expected a normal Gradle prepare.');
  }
  for (const member of [layerArtifact, layerMetadata]) {
    const file = path.join(producer.home, member);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'seed');
    await utimes(file, 1, 1);
  }
  const before = await post(producer);
  if (before.outcome !== 'published' || !before.key) {
    throw new Error('Expected a Gradle generation.');
  }
  const publisher = await fixture('gradle', inputs);
  const actual = await prepare(publisher);
  if (!('store' in actual)) {
    throw new Error('Expected a normal Gradle prepare.');
  }
  expect(actual.store.codec.options.model.family).toBe(initial.store.codec.options.model.family);
  expect((await preparedSweep(publisher)).sweep?.[0]).toBe('complete');
  await writeFile(path.join(publisher.home, layerMetadata), 'authoritative update');
  const after = await post(publisher);
  if (after.outcome !== 'published' || !after.key) {
    throw new Error('Expected a swept Gradle generation.');
  }
  const model = actual.store.codec.options.model;
  const swept = await restoreGeneration(producer, after.key, model);
  expect(await actual.store.root.stat(layerArtifact)).toBeNull();
  expect(swept[8][1][0]).toBe('object');
  const reader = await fixture('gradle', { ...inputs, 'read-only': 'true' });
  await prepare(reader);
  expect(reader.outputs.get('restored-cache-key')).toBe(after.key);
  expect(await readFile(path.join(reader.home, layerMetadata), 'utf8')).toBe(
    'authoritative update',
  );
});

it.each(['writable', 'read-only'] as const)(
  'suppresses the Gradle seed during the force grace on %s runs in the same family',
  async (access) => {
    const { worker, dependencies, family } = await warmLayerProvider(
      { 'read-only': String(access === 'read-only') },
      Date.now() - 3 * 86400000 - 60000,
    );
    const result = await runStreamingPrepare(dependencies);
    if (!('store' in result)) {
      throw new Error('Expected normal prepare.');
    }
    expect(worker.outputs.get('dependency-gc-due')).toBe('true');
    expect(result.dependencyGc).toEqual({ due: 'true', force: false });
    expect(result.store.codec.options.model.family).toBe(family);
    expect(result.dependencyLayer).toBeNull();
    expect(await readFile(worker.home + '/' + layerArtifact, 'utf8')).toBe('seed');
    const outcome = await runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle });
    if (access === 'read-only') {
      expect(outcome.outcome).toBe('read-only');
      expect(worker.artifacts.upload).not.toHaveBeenCalled();
    } else {
      expect(outcome.outcome).toBe('worker-uploaded');
      const resultSummary = await readUploadedWorker(worker, result.store.codec.options);
      expect(resultSummary.identity[1]).toBe(3);
      expect(resultSummary.identity[8]).toEqual([
        'sweep-usage',
        result.restoredKey,
        result.cutoff,
        expect.any(Number),
        ['data'],
      ]);
    }
  },
);

it('reports available and explicitly empty sweep partitions while omitting cold partitions', async () => {
  const inputs = {
    'cache-partitions': JSON.stringify([
      { id: 'cold', includes: ['cold/**'] },
      { id: 'empty', includes: ['empty/**'] },
    ]),
  };
  const producer = await fixture('maven', inputs);
  const prepared = await runStreamingPrepare(producer.deps);
  if (!('store' in prepared)) {
    throw new Error('Expected normal prepare.');
  }
  for (const partition of ['data', 'cold']) {
    await mkdir(path.join(producer.home, partition));
    await writeFile(path.join(producer.home, partition, 'file'), 'cached');
  }
  const published = await runStreamingPost(producer.post);
  if (published.outcome !== 'published' || !published.key) {
    throw new Error('Expected publication.');
  }
  const generation = await restoreGeneration(
    producer,
    published.key,
    prepared.store.codec.options.model,
  );
  const cold = generation[8].find((entry) => entry[0] === 'object' && entry[1] === 'cold');
  if (!cold || cold[0] !== 'object') {
    throw new Error('Expected cold fixture object.');
  }
  expect(producer.sdk.objects.delete(cold[2][2])).toBe(true);

  const worker = await fixture('maven', { ...inputs, 'job-mode': 'distributed-worker' });
  const ready = await runStreamingPrepare({
    ...worker.deps,
    cacheBackend: async () => producer.sdk.backend,
  });
  if (!('store' in ready)) {
    throw new Error('Expected normal prepare.');
  }
  expect(ready.restoreStatus).toBe('current-lineage-partial-hit');
  expect(worker.outputs.get('dependency-gc-due')).toBe('true');
  expect((await runStreamingPost(worker.post)).outcome).toBe('worker-uploaded');
  const { identity } = await readUploadedWorker(worker, ready.store.codec.options);
  expect(identity[1]).toBe(3);
  if (identity[1] === 3) {
    expect(identity[8][4]).toEqual(['data', 'empty']);
  }
});

it.each(['failed', 'unreadable'] as const)(
  'withholds sweep evidence but publishes changes when the build outcome is %s',
  async (outcome) => {
    const producer = await fixture('maven');
    if (!('store' in (await runStreamingPrepare(producer.deps)))) {
      throw new Error('Expected normal prepare.');
    }
    await mkdir(path.join(producer.home, 'data'));
    await writeFile(path.join(producer.home, 'data', 'file'), 'cached');
    expect((await runStreamingPost(producer.post)).outcome).toBe('published');

    const worker = await fixture('maven', { 'job-mode': 'distributed-worker' });
    const ready = await runStreamingPrepare({
      ...worker.deps,
      cacheBackend: async () => producer.sdk.backend,
    });
    if (!('store' in ready)) {
      throw new Error('Expected normal prepare.');
    }
    expect(worker.outputs.get('dependency-gc-due')).toBe('true');
    await writeFile(path.join(worker.home, 'data', 'added'), 'worker');
    worker.loadReport.mockImplementation(async () => {
      if (outcome === 'unreadable') {
        throw new Error('unreadable report');
      }
      return { anyBuildFailed: true, warnings: [], summaryLines: [], logLines: [], builds: [] };
    });

    const post = runStreamingPost(worker.post);
    if (outcome === 'unreadable') {
      // Publication precedes reporting, which still surfaces the unreadable report.
      await expect(post).rejects.toThrow('unreadable report');
    } else {
      expect((await post).outcome).toBe('worker-uploaded');
    }
    expect(worker.artifacts.upload).toHaveBeenCalledTimes(1);
    expect(worker.loadReport).toHaveBeenCalledTimes(1);
    expect(worker.warning).toHaveBeenCalledWith(
      expect.stringContaining('Sweep evidence withheld: a build in this job failed'),
    );
    const { identity } = await readUploadedWorker(worker, ready.store.codec.options);
    expect(identity[1]).toBe(1);
  },
);

it('keeps ordinary archive identity for a due Gradle writer using an external seed', async () => {
  const { worker, dependencies } = await warmLayerProvider({}, null);
  worker.host.exportEnvironmentVariable('GRADLE_RO_DEP_CACHE', '/external-seed');
  const ready = await runStreamingPrepare({
    ...dependencies,
    ciProvider: { ...dependencies.ciProvider, context: { ...worker.ci, jobName: 'writer' } },
  });
  if (!('store' in ready)) {
    throw new Error('Expected normal prepare.');
  }
  expect(worker.outputs.get('dependency-gc-due')).toBe('true');
  expect(ready.dependencyLayer).toBeNull();
  expect(await readFile(worker.home + '/' + layerArtifact, 'utf8')).toBe('seed');
  expect(
    (await runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle })).outcome,
  ).toBe('worker-uploaded');
  const { identity } = await readUploadedWorker(worker, ready.store.codec.options, ['metadata']);
  expect(identity[1]).toBe(1);
});

it.each([
  [true, 'timestamp'],
  [false, 'timestamp'],
  [true, 'off'],
] as const)(
  'publishes a warm seed last with export-layer-environment=%s and cache-gc-mode=%s',
  async (exportEnvironment, gcMode) => {
    const { worker, dependencies, inspect } = await warmLayerProvider(
      { 'export-layer-environment': String(exportEnvironment), 'cache-gc-mode': gcMode },
      gcMode === 'off' ? null : undefined,
    );
    const output = vi.spyOn(worker.host, 'setOutput'),
      environment = vi.spyOn(worker.host, 'exportEnvironmentVariable');
    const result = await runStreamingPrepare(dependencies);
    if (!('dependencyLayer' in result) || !result.dependencyLayer) {
      throw new Error('No warm seed');
    }
    expect(worker.outputs.get('dependency-gc-due')).toBe('false');
    expect(worker.state.get(STREAMING_LAYER_ACTIVATED_STATE)).toBe(
      result.store.codec.options.invocation,
    );
    const seed = String(worker.outputs.get('gradle-ro-dep-cache'));
    expect(await readFile(seed + '/modules-2/files-2.1/g/a/1/hash/a.jar', 'utf8')).toBe('seed');
    expect(worker.info.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      output.mock.invocationCallOrder.at(-1)!,
    );
    if (exportEnvironment) {
      expect(environment).toHaveBeenCalledExactlyOnceWith('GRADLE_RO_DEP_CACHE', seed);
      expect(worker.host.getEnvironmentVariable('GRADLE_RO_DEP_CACHE')).toBe(seed);
    } else {
      expect(environment).not.toHaveBeenCalled();
    }
    expect(
      (await runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle })).outcome,
    ).toBe('worker-uploaded');
    expect(inspect).toHaveBeenCalledTimes(2);
    await expect(readFile(seed + '/modules-2/metadata-2.107/descriptors.bin')).rejects.toThrow(
      /ENOENT/,
    );
  },
);

it.each([true, false])(
  'rejects an existing Gradle layer before provisioning or backend access with environment export %s',
  async (exportEnvironment) => {
    const f = await fixture('gradle', {
      ...layerInputs,
      'job-mode': 'distributed-worker',
      'export-layer-environment': String(exportEnvironment),
    });
    f.host.exportEnvironmentVariable('GRADLE_RO_DEP_CACHE', '/caller/cache');
    await expect(
      runStreamingPrepare({ ...f.deps, buildToolAdapterFactory: () => layerAdapter(f) }),
    ).rejects.toThrow(/already set.*disable dependency-cache-layer/);
    expect(f.provision).not.toHaveBeenCalled();
    expect(f.sdk.calls).toHaveLength(0);
    expect(f.artifacts.list).not.toHaveBeenCalled();
  },
);

it.each(['report', 'output', 'environment'] as const)(
  'settles a private or advertised seed when final %s fails',
  async (failure) => {
    const { worker, dependencies, inspect } = await warmLayerProvider();
    let seed = '';
    const output = worker.host.setOutput.bind(worker.host);
    vi.spyOn(worker.host, 'setOutput').mockImplementation((name, value) => {
      output(name, value);
      if (name === 'gradle-ro-dep-cache' && value) {
        seed = String(value);
        if (failure === 'output') {
          throw new Error('output failure');
        }
      }
    });
    if (failure === 'environment') {
      const publish = worker.host.exportEnvironmentVariable.bind(worker.host);
      vi.spyOn(worker.host, 'exportEnvironmentVariable').mockImplementation((name, value) => {
        publish(name, value);
        throw new Error('environment failure');
      });
    }
    const request =
      failure === 'report'
        ? {
            ...dependencies,
            reportSink: async () => ({
              ...worker.sink,
              publishSummary: async () => {
                throw new Error('report failure');
              },
            }),
          }
        : dependencies;
    await expect(runStreamingPrepare(request)).rejects.toThrow(failure + ' failure');
    expect(worker.state.has(STREAMING_LAYER_ACTIVATED_STATE)).toBe(false);
    const raw = worker.state.get(STREAMING_INVOCATION_STATE)!;
    const anchor = decodeInvocationAnchor(raw);
    if (anchor[0] !== 'streaming-lifecycle') {
      throw new Error('anchor');
    }
    const opened = await OpenedInvocation.open(anchor, worker.budget);
    if (failure === 'report') {
      expect(await readdir(opened.store.root.resolve(opened.store.prefix + 'seed'))).toEqual([]);
      expect(seed).toBe('');
      expect(inspect).toHaveBeenCalledTimes(1);
    } else {
      // A later always()/continue-on-error step can still consume the successful output.
      expect(seed).not.toBe('');
      expect(await readFile(seed + '/modules-2/metadata-2.107/descriptors.bin', 'utf8')).toBe(
        'seed',
      );
      expect(await readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME, 'utf8')).toContain(
        'gradle-installation',
      );
      expect(inspect).toHaveBeenCalledTimes(1);
      const capture = vi.spyOn(observationCapture, 'captureObservations');
      worker.removeHooks.mockImplementation(async () => {
        await cleanupGradleBuildResultCapture(worker.home);
        return [];
      });
      expect(
        (await runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle })).outcome,
      ).toBe('skipped');
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(capture).not.toHaveBeenCalled();
      expect(worker.artifacts.upload).not.toHaveBeenCalled();
      expect(worker.backend).not.toHaveBeenCalled();
      await expect(readFile(seed + '/modules-2/metadata-2.107/descriptors.bin')).rejects.toThrow(
        /ENOENT/,
      );
      await expect(readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME)).rejects.toThrow(
        /ENOENT/,
      );
      expect((await OpenedInvocation.open(anchor, worker.budget)).state[7]?.[1]).toBe('abandoned');
    }
  },
);

it.each(['output', 'environment'] as const)(
  'keeps the seed live for later consumers after successful %s publication followed by cancellation',
  async (point) => {
    const { worker, dependencies, inspect } = await warmLayerProvider();
    const controller = new AbortController(),
      output = worker.host.setOutput.bind(worker.host);
    const publish = worker.host.exportEnvironmentVariable.bind(worker.host);
    const environment = vi
      .spyOn(worker.host, 'exportEnvironmentVariable')
      .mockImplementation((name, value) => {
        publish(name, value);
        if (point === 'environment') {
          controller.abort(new Error('activation cancelled'));
        }
      });
    vi.spyOn(worker.host, 'setOutput').mockImplementation((name, value) => {
      output(name, value);
      if (name === 'gradle-ro-dep-cache' && value && point === 'output') {
        controller.abort(new Error('activation cancelled'));
      }
    });
    await expect(
      runStreamingPrepare({ ...dependencies, signal: controller.signal }),
    ).rejects.toThrow('activation cancelled');
    if (point === 'output') {
      expect(environment).not.toHaveBeenCalled();
    } else {
      expect(environment).toHaveBeenCalledOnce();
    }
    expect(inspect).toHaveBeenCalledTimes(1);
    const seed = String(worker.outputs.get('gradle-ro-dep-cache'));
    if (point === 'environment') {
      expect(worker.host.getEnvironmentVariable('GRADLE_RO_DEP_CACHE')).toBe(seed);
    }
    expect(await readFile(seed + '/modules-2/metadata-2.107/descriptors.bin', 'utf8')).toBe('seed');
    expect(await readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME, 'utf8')).toContain(
      'gradle-installation',
    );
    const capture = vi.spyOn(observationCapture, 'captureObservations');
    worker.removeHooks.mockImplementation(async () => {
      await cleanupGradleBuildResultCapture(worker.home);
      return [];
    });
    expect(
      (
        await runStreamingPost({
          ...worker.post,
          signal: controller.signal,
          lifecycle: dependencies.lifecycle,
        })
      ).outcome,
    ).toBe('skipped');
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(capture).not.toHaveBeenCalled();
    expect(worker.artifacts.upload).not.toHaveBeenCalled();
    expect(worker.backend).not.toHaveBeenCalled();
    await expect(readFile(seed + '/modules-2/metadata-2.107/descriptors.bin')).rejects.toThrow(
      /ENOENT/,
    );
    await expect(readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME)).rejects.toThrow(
      /ENOENT/,
    );
  },
);

it('retains the advertised seed and operational hooks if failed-prepare post cannot settle consumers', async () => {
  const { worker, dependencies, inspect } = await warmLayerProvider();
  const publish = worker.host.exportEnvironmentVariable.bind(worker.host);
  vi.spyOn(worker.host, 'exportEnvironmentVariable').mockImplementation((name, value) => {
    publish(name, value);
    throw new Error('environment failed');
  });
  await expect(runStreamingPrepare(dependencies)).rejects.toThrow('environment failed');
  const seed = String(worker.outputs.get('gradle-ro-dep-cache'));
  inspect.mockResolvedValue({ remaining: false, uncertain: true });
  const capture = vi.spyOn(observationCapture, 'captureObservations');
  await expect(
    runStreamingPost({ ...worker.post, lifecycle: dependencies.lifecycle }),
  ).rejects.toThrow('Failed-prepare Gradle seed retained at ' + seed);
  expect(capture).not.toHaveBeenCalled();
  expect(worker.removeHooks).not.toHaveBeenCalled();
  expect(worker.artifacts.upload).not.toHaveBeenCalled();
  expect(worker.backend).not.toHaveBeenCalled();
  expect(await readFile(seed + '/modules-2/metadata-2.107/descriptors.bin', 'utf8')).toBe('seed');
  expect(await readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME, 'utf8')).toContain(
    'gradle-installation',
  );
  expect(worker.warning.mock.calls.flat().join(' ')).toContain(seed);
});

it.each(['advertisement-only', 'no-markers', 'foreign-terminal', 'aborted-work'] as const)(
  'uses cleanup-only post for interrupted seed activation with %s and no prepare-failed flag',
  async (interruption) => {
    const { worker, dependencies, inspect } = await warmLayerProvider();
    const ready = await runStreamingPrepare(dependencies);
    if (!('dependencyLayer' in ready) || !ready.dependencyLayer) {
      throw new Error('No warm seed');
    }
    expect(worker.state.get(STREAMING_LAYER_ADVERTISEMENT_STATE)).toBe(
      ready.store.codec.options.invocation,
    );
    expect(worker.state.get(STREAMING_LAYER_ACTIVATED_STATE)).toBe(
      ready.store.codec.options.invocation,
    );
    // Recreate the durable state at interruption: build-ready and its frozen handoff exist,
    // but completion of activation was never witnessed. Generic exception handling did not run.
    worker.state.delete(JOB_PREPARE_FAILED_STATE);
    worker.state.delete(STREAMING_LAYER_ACTIVATED_STATE);
    const seed = String(worker.outputs.get('gradle-ro-dep-cache'));
    if (interruption === 'no-markers') {
      worker.state.delete(STREAMING_LAYER_ADVERTISEMENT_STATE);
      worker.outputs.delete('gradle-ro-dep-cache');
      worker.host.exportEnvironmentVariable('GRADLE_RO_DEP_CACHE', '');
    }
    if (interruption === 'foreign-terminal') {
      worker.state.set(STREAMING_LAYER_ACTIVATED_STATE, '0'.repeat(64));
    }
    expect(await readFile(seed + '/modules-2/metadata-2.107/descriptors.bin', 'utf8')).toBe('seed');
    expect(await readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME, 'utf8')).toContain(
      'gradle-installation',
    );
    const capture = vi.spyOn(observationCapture, 'captureObservations');
    worker.removeHooks.mockImplementation(async () => {
      await cleanupGradleBuildResultCapture(worker.home);
      return [];
    });
    const abort = new AbortController();
    if (interruption === 'aborted-work') {
      abort.abort(new Error('work already cancelled'));
    }
    expect(
      (
        await runStreamingPost({
          ...worker.post,
          signal: abort.signal,
          lifecycle: dependencies.lifecycle,
        })
      ).outcome,
    ).toBe('skipped');
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(capture).not.toHaveBeenCalled();
    expect(worker.artifacts.upload).not.toHaveBeenCalled();
    expect(worker.backend).not.toHaveBeenCalled();
    expect(worker.loadReport).not.toHaveBeenCalled();
    expect((await OpenedInvocation.open(ready.anchor, worker.budget)).state[7]?.[1]).toBe(
      'abandoned',
    );
    await expect(readFile(seed + '/modules-2/metadata-2.107/descriptors.bin')).rejects.toThrow(
      /ENOENT/,
    );
    await expect(readFile(worker.home + '/init.d/' + INIT_SCRIPT_FILE_NAME)).rejects.toThrow(
      /ENOENT/,
    );
  },
);
