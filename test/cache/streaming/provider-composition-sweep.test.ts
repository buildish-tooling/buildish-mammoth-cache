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

import { rm, mkdir, writeFile, readFile, utimes } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { runStreamingPrepare } from '../../../src/phases/streaming/prepare';
import * as observationCapture from '../../../src/cache/streaming/observation/observation-capture';
import { runStreamingPost } from '../../../src/phases/streaming/post';
import { memoryArtifacts } from './memory-artifact-fixture';
import {
  fixture,
  restoreGeneration,
  setGenerationSweepAt,
  publishSweepBase,
  preparedSweep,
} from './provider-composition-fixtures';

it.each([2, 8])(
  'sweeps inherited direct files and %s Maven units without an additional cache walk',
  async (count) => {
    const inputs = {
      'cache-partitions': JSON.stringify([{ id: 'repository', includes: ['repository/**'] }]),
    };
    const aged = new Date(1000);
    const units = Array.from({ length: count }, (_, i) => `repository/g/shared/v${i}`);
    const files = Object.fromEntries(
      units.flatMap((unit) => [
        [unit + '/package.jar', 'artifact'],
        [unit + '/_remote.repositories', 'origin'],
      ]),
    );
    const { producer } = await publishSweepBase(
      inputs,
      {
        ...files,
        'data/old': 'old',
        'data/overwritten': 'old',
        'data/removed-then-added': 'old',
      },
      aged,
    );
    const restore = async (cacheGcMode: 'timestamp' | 'off') => {
      const publisher = await fixture('maven', { ...inputs, 'cache-gc-mode': cacheGcMode });
      publisher.provision.mockImplementation(async () => {
        await mkdir(publisher.home + '/data');
        await writeFile(publisher.home + '/data/extra', 'extra');
        await utimes(publisher.home + '/data/extra', aged, aged);
        return { items: [], warnings: [], additionalOutputs: {} };
      });
      publisher.hooks.mockImplementation(async () => {
        const overwritten = publisher.home + '/data/overwritten';
        const replaced = publisher.home + '/data/removed-then-added';
        await writeFile(overwritten, 'new');
        await utimes(overwritten, aged, aged);
        await rm(replaced);
        await writeFile(replaced, 'new');
        await utimes(replaced, aged, aged);
      });
      const ready = await runStreamingPrepare({
        ...publisher.deps,
        now: () => Date.now() + 1000,
        cacheBackend: async () => producer.sdk.backend,
      });
      if (!('store' in ready)) {
        throw new Error('Expected normal prepare.');
      }
      return { publisher, ready };
    };
    const ordinary = await restore('off');
    const due = await restore('timestamp');
    expect(due.ready.store.root.work.nativeWalks).toBe(ordinary.ready.store.root.work.nativeWalks);
    const capture = observationCapture.captureObservations;
    const captureWork: { walks: number; stats: number }[] = [];
    vi.spyOn(observationCapture, 'captureObservations').mockImplementation(
      async (store, options) => {
        const before = store.root.work.nativeWalks;
        const observation = await capture(store, options);
        captureWork.push({
          walks: store.root.work.nativeWalks - before,
          stats: observation.work.stats,
        });
        return observation;
      },
    );
    const baseline = (await preparedSweep(due.publisher)).sweep?.[3];
    if (!baseline) {
      throw new Error('Expected a frozen sweep baseline.');
    }
    expect(
      (
        await runStreamingPost({
          ...ordinary.publisher.post,
          cacheBackend: async () => producer.sdk.backend,
        })
      ).outcome,
    ).toBe('published');
    const result = await runStreamingPost({
      ...due.publisher.post,
      cacheBackend: async () => producer.sdk.backend,
    });
    expect(result.outcome).toBe('published');
    expect(captureWork[0].walks).toBe(1);
    expect(captureWork[1]).toEqual(captureWork[0]);
    expect(await due.ready.store.root.stat('data/old')).toBeNull();
    for (const unit of units) {
      expect(await due.ready.store.root.stat(unit + '/package.jar')).toBeNull();
      expect(await due.ready.store.root.stat(unit + '/_remote.repositories')).toBeNull();
    }
    expect(await readFile(due.publisher.home + '/data/extra', 'utf8')).toBe('extra');
    expect(await readFile(due.publisher.home + '/data/overwritten', 'utf8')).toBe('new');
    expect(await readFile(due.publisher.home + '/data/removed-then-added', 'utf8')).toBe('new');
    expect(await due.ready.store.root.stat(baseline[2])).toBeNull();
  },
);

it('publishes a timestamp-only sweep and carries the timestamp through default-ref inheritance', async () => {
  const { producer, key, model } = await publishSweepBase();
  const original = await restoreGeneration(producer, key, model);
  const publisher = await fixture('maven');
  const sdk = producer.sdk.backend;
  await runStreamingPrepare({ ...publisher.deps, cacheBackend: async () => sdk });
  expect(publisher.outputs.get('dependency-gc-due')).toBe('true');
  expect((await preparedSweep(publisher)).sweep?.[0]).toBe('complete');
  producer.sdk.calls.length = 0;
  const before = Date.now();
  const result = await runStreamingPost({ ...publisher.post, cacheBackend: async () => sdk });
  if (result.outcome !== 'published' || !result.key) {
    throw new Error('Expected timestamp-only publication.');
  }
  expect(result.key).not.toBe(key);
  expect(
    producer.sdk.calls.filter((call) => call.kind === 'save').map((call) => call.paths),
  ).toEqual([['record.json']]);
  const swept = await restoreGeneration(producer, result.key, model);
  expect(swept[8]).toEqual(original[8]);
  expect(swept[9]).toEqual(original[9]);
  expect(swept[12]).toBeGreaterThanOrEqual(before);
  expect(swept[12]).toBeLessThanOrEqual(Date.now());

  const fresh = await fixture('maven');
  await runStreamingPrepare({ ...fresh.deps, cacheBackend: async () => sdk });
  expect(fresh.outputs.get('dependency-gc-due')).toBe('false');
  expect(await runStreamingPost({ ...fresh.post, cacheBackend: async () => sdk })).toEqual({
    outcome: 'no-change',
    key: swept[11],
  });

  const fallback = await fixture('maven');
  await runStreamingPrepare({
    ...fallback.deps,
    cacheBackend: async () => sdk,
    ciProvider: {
      ...fallback.deps.ciProvider,
      context: { ...fallback.ci, resolvedRefName: 'feature', defaultBranch: 'main' },
    },
  });
  expect(fallback.outputs.get('dependency-gc-due')).toBe('false');
  expect((await preparedSweep(fallback)).sweep).toBeUndefined();
  const publication = await runStreamingPost({ ...fallback.post, cacheBackend: async () => sdk });
  if (publication.outcome !== 'published' || !publication.key) {
    throw new Error('Expected fallback-lineage publication.');
  }
  const inherited = await restoreGeneration(producer, publication.key, model);
  expect(inherited[12]).toBe(swept[12]);
  expect(inherited[8]).toEqual(swept[8]);
});

it('protects accepted sweep reads and backdated worker replacements in the publisher', async () => {
  const aged = new Date(1000);
  const { producer } = await publishSweepBase(
    {},
    {
      'data/read': 'read',
      'data/unread': 'unread',
      'data/replaced': 'original',
    },
    aged,
  );
  const artifacts = memoryArtifacts();
  const sdk = producer.sdk.backend;
  const worker = await fixture('maven', { 'job-mode': 'distributed-worker' });
  worker.hooks.mockImplementation(async () => {
    await utimes(worker.home + '/data/read', new Date(Date.now() + 60000), aged);
    await delay(10);
  });
  await runStreamingPrepare({ ...worker.deps, cacheBackend: async () => sdk });
  await writeFile(worker.home + '/data/replaced', 'changed');
  await utimes(worker.home + '/data/replaced', aged, aged);
  expect(
    (await runStreamingPost({ ...worker.post, artifactBackend: async () => artifacts.api }))
      .outcome,
  ).toBe('worker-uploaded');
  const publisher = await fixture('maven', {
    'job-mode': 'distributed-aggregator',
    'dependent-jobs': 'A',
  });
  await runStreamingPrepare({
    ...publisher.deps,
    ciProvider: {
      ...publisher.deps.ciProvider,
      context: { ...publisher.ci, jobName: 'publisher' },
    },
    artifactBackend: async () => artifacts.api,
    cacheBackend: async () => sdk,
    now: () => Date.now() + 1000,
  });
  expect((await preparedSweep(publisher)).sweep?.[0]).toBe('complete');
  expect(
    (await runStreamingPost({ ...publisher.post, cacheBackend: async () => sdk })).outcome,
  ).toBe('published');
  expect(await readFile(publisher.home + '/data/read', 'utf8')).toBe('read');
  expect(await readFile(publisher.home + '/data/replaced', 'utf8')).toBe('changed');
  await expect(readFile(publisher.home + '/data/unread')).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['partition object', 'generation record'] as const)(
  'keeps the prior timestamp after an unconfirmed %s save',
  async (failure) => {
    const { producer, key, model } = await publishSweepBase();
    const publisher = await fixture('maven');
    const sdk = producer.sdk.backend;
    await runStreamingPrepare({ ...publisher.deps, cacheBackend: async () => sdk });
    await writeFile(publisher.home + '/data/added', 'new');
    const save = sdk.saveCache.bind(sdk);
    const mock = vi.spyOn(sdk, 'saveCache').mockImplementation((paths, key, options) => {
      const record = paths.some((name) => path.basename(name) === 'record.json');
      return record === (failure === 'generation record')
        ? Promise.resolve(-1)
        : save(paths, key, options);
    });
    const result = await runStreamingPost({ ...publisher.post, cacheBackend: async () => sdk });
    expect(result).toEqual({ outcome: 'abandoned', key: null });
    const records = mock.mock.calls.filter(([paths]) =>
      paths.some((name) => path.basename(name) === 'record.json'),
    );
    expect(records).toHaveLength(failure === 'generation record' ? 1 : 0);
    expect((await restoreGeneration(producer, key, model))[12]).toBeNull();
  },
);

it.each([
  { state: 'during grace', expected: undefined },
  { state: 'at force', expected: 'forced' },
  { state: 'bootstrap', expected: 'forced' },
  { state: 'disabled force at bootstrap', expected: undefined },
  { state: 'cold', expected: undefined },
  { state: 'standalone', expected: 'complete' },
])(
  'freezes publisher eligibility with no dependent-jobs at $state',
  async ({ state, expected }) => {
    const inputs = {
      'cache-partitions': JSON.stringify([{ id: 'empty', includes: ['empty/**'] }]),
    };
    const { producer, key, model } = await publishSweepBase(inputs);
    const timestamp = 1000;
    const selected =
      state === 'during grace' || state === 'at force'
        ? await setGenerationSweepAt(producer, key, model, timestamp)
        : await restoreGeneration(producer, key, model);
    if (state === 'cold') {
      const entry = selected[8].find((entry) => entry[0] === 'object');
      if (entry?.[0] !== 'object') {
        throw new Error('Expected a cached base object.');
      }
      expect(producer.sdk.objects.delete(entry[2][2])).toBe(true);
    }
    const f = await fixture('maven', {
      ...inputs,
      'job-mode': state === 'standalone' ? 'standalone' : 'distributed-aggregator',
      ...(state === 'at force' && { 'dependent-jobs': '' }),
      ...(state === 'disabled force at bootstrap' && { 'dependency-gc-force-grace-days': 'off' }),
    });
    const forceAt =
      timestamp + f.config.dependencyGcIntervalMs + (f.config.dependencyGcForceGraceMs ?? 0);
    await runStreamingPrepare({
      ...f.deps,
      cacheBackend: async () => producer.sdk.backend,
      now: () => (state === 'during grace' ? forceAt - 1 : forceAt),
    });
    const { sweep, key: frozenKey } = await preparedSweep(f);
    expect(f.outputs.get('dependency-gc-due')).toBe('true');
    expect(frozenKey).toBe(selected[11]);
    expect(sweep?.[0]).toBe(expected);
    if (sweep) {
      expect(sweep[1]).toBe(0);
      expect(sweep[2]).toBeNull();
    }
  },
);

it.each([
  { workerState: 'current', mode: 'complete', differs: false },
  { workerState: 'stale', mode: undefined, differs: false },
  { workerState: 'mismatched', mode: 'forced', differs: true },
  { workerState: 'missing', mode: undefined, differs: false },
  { workerState: 'missing-strict', mode: undefined, differs: false },
  { workerState: 'partial', mode: undefined, differs: false },
])(
  'preserves ordinary artifact admission for a $workerState worker',
  async ({ workerState, mode, differs }) => {
    const { producer, key, model } = await publishSweepBase();
    const timestamp = Date.now() - 3 * 86400000 - 60000;
    const selected = await setGenerationSweepAt(producer, key, model, timestamp);
    const artifacts = memoryArtifacts();
    const missing = workerState.startsWith('missing');
    if (!missing) {
      const worker = await fixture('maven', { 'job-mode': 'distributed-worker' });
      await runStreamingPrepare({ ...worker.deps, cacheBackend: async () => producer.sdk.backend });
      await writeFile(worker.home + '/data/contribution', 'ordinary');
      expect(
        (await runStreamingPost({ ...worker.post, artifactBackend: async () => artifacts.api }))
          .outcome,
      ).toBe('worker-uploaded');
    }
    const base = differs
      ? await setGenerationSweepAt(producer, key, model, timestamp - 1000)
      : selected;
    const f = await fixture('maven', {
      'job-mode': 'distributed-aggregator',
      'dependent-jobs': workerState === 'partial' ? 'A, B' : 'A',
      ...(workerState === 'missing-strict' && { 'allow-missing-dependent-jobs': 'false' }),
    });
    const start =
      base[12]! +
      f.config.dependencyGcIntervalMs +
      (differs ? f.config.dependencyGcForceGraceMs! : 0);
    const preparing = runStreamingPrepare({
      ...f.deps,
      ciProvider: {
        ...f.deps.ciProvider,
        context: { ...f.ci, jobName: 'parent', runAttempt: workerState === 'stale' ? 2 : 1 },
      },
      artifactBackend: async () => artifacts.api,
      cacheBackend: async () => producer.sdk.backend,
      now: () => start,
    });
    if (workerState === 'missing-strict') {
      await expect(preparing).rejects.toThrow(/no artifact/i);
      return;
    }
    await preparing;
    if (missing) {
      // The missing job keeps the aggregation going but prevents a complete sweep.
      expect(f.warning).toHaveBeenCalledWith(
        expect.stringContaining('Dependent jobs without a worker artifact: A.'),
      );
      await expect(readFile(f.home + '/data/contribution', 'utf8')).rejects.toThrow();
    } else {
      expect(await readFile(f.home + '/data/contribution', 'utf8')).toBe('ordinary');
    }
    if (workerState === 'partial') {
      expect(f.warning).toHaveBeenCalledWith(
        expect.stringContaining('Dependent jobs without a worker artifact: B.'),
      );
    }
    const { sweep, key: frozenKey, root } = await preparedSweep(f);
    expect(sweep?.[0]).toBe(mode);
    expect(frozenKey).toBe(base[11]);
    if (differs) {
      expect(f.warning).toHaveBeenCalledWith(
        expect.stringContaining("Worker 'A' observed a different cache generation"),
      );
      const alt = sweep?.[2];
      expect(alt).toBeTruthy();
      if (alt) {
        expect(await root.stat(alt[2])).toBeTruthy();
        expect(
          (await runStreamingPost({ ...f.post, cacheBackend: async () => producer.sdk.backend }))
            .outcome,
        ).toBe('published');
        expect(await root.stat(alt[2])).toBeNull();
      }
    } else if (workerState === 'partial') {
      // The available worker's contribution is published without the missing one.
      expect(
        (await runStreamingPost({ ...f.post, cacheBackend: async () => producer.sdk.backend }))
          .outcome,
      ).toBe('published');
    } else {
      expect(f.warning).not.toHaveBeenCalledWith(
        expect.stringContaining('different cache generation'),
      );
    }
  },
);
