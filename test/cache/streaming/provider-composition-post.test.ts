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

import { mkdir, writeFile, readFile, utimes } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  runStreamingPrepare,
  STREAMING_INVOCATION_STATE,
} from '../../../src/phases/streaming/prepare';
import {
  Digest,
  encodeRecord,
  rawSha,
  type Value,
} from '../../../src/cache/streaming/codec/encoding';
import * as observationCapture from '../../../src/cache/streaming/observation/observation-capture';
import * as basePost from '../../../src/cache/streaming/base-post';
import { runStreamingPost } from '../../../src/phases/streaming/post';
import {
  decodeInvocationAnchor,
  OpenedInvocation,
} from '../../../src/cache/streaming/lifecycle/invocation';
import { ObservationIndex } from '../../../src/cache/streaming/observation/observation-index';
import { readGradleActionInputs } from '../../../src/build-tool/gradle/config';
import { normalizeSharedActionConfig } from '../../../src/config/normalize';
import { fixture, captureLines } from './provider-composition-fixtures';

it('keeps an unrelated source warning and adds the exact unavailable warning once', async () => {
  const f = await fixture('maven');
  await runStreamingPrepare(f.deps);
  const warning = vi.spyOn(f.host, 'warning');
  vi.spyOn(basePost, 'postStreamingBase').mockImplementation(async (request) => {
    request.onWarning?.('Unrelated source-layout warning.');
    return { outcome: 'feature-unavailable', key: null };
  });
  expect((await runStreamingPost(f.post)).outcome).toBe('feature-unavailable');
  expect(warning.mock.calls.map(([message]) => message)).toEqual([
    'Unrelated source-layout warning.',
    'Cache save skipped: cache backend is unavailable.',
  ]);
});

it.each(['unavailable', 'unconfirmed'] as const)(
  'reports actual base %s once without a publication receipt',
  async (kind) => {
    const f = await fixture('maven');
    await runStreamingPrepare(f.deps);
    await mkdir(f.home + '/data');
    await writeFile(f.home + '/data/a', 'body');
    const warning = vi.spyOn(f.host, 'warning'),
      api = {
        ...f.sdk.backend,
        isFeatureAvailable: () => kind !== 'unavailable',
        saveCache: async () => -1,
      };
    const result = await runStreamingPost({ ...f.post, cacheBackend: async () => api });
    expect(result.outcome).toBe(kind === 'unavailable' ? 'feature-unavailable' : 'abandoned');
    expect(warning).toHaveBeenCalledTimes(1);
    expect(f.sdk.calls.filter((c) => c.kind === 'save')).toEqual([]);
    const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
    if (anchor[0] !== 'streaming-lifecycle') {
      throw new Error('anchor');
    }
    const opened = await OpenedInvocation.open(anchor, f.budget);
    expect(opened.state[7]).toEqual(['outcome', result.outcome, null, null, null]);
    expect(await readFile(f.home + '/data/a', 'utf8')).toBe('body');
  },
);
it('reports an actual outgoing worker rejection without discovery or a success receipt', async () => {
  const f = await fixture('maven', { 'job-mode': 'distributed-worker' });
  await runStreamingPrepare(f.deps);
  await mkdir(f.home + '/data');
  await writeFile(f.home + '/data/a', 'body');
  const warning = vi.spyOn(f.host, 'warning');
  f.artifacts.upload.mockRejectedValueOnce(new Error('upload response lost'));
  expect((await runStreamingPost(f.post)).outcome).toBe('abandoned');
  expect(warning).toHaveBeenCalledTimes(1);
  expect(f.artifacts.upload).toHaveBeenCalledTimes(1);
  expect(f.artifacts.list).not.toHaveBeenCalled();
  expect(f.artifacts.get).not.toHaveBeenCalled();
  expect(f.artifacts.download).not.toHaveBeenCalled();
  const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
  if (anchor[0] !== 'streaming-lifecycle') {
    throw new Error('anchor');
  }
  expect((await OpenedInvocation.open(anchor, f.budget)).state[7]).toEqual([
    'outcome',
    'abandoned',
    null,
    null,
    null,
  ]);
});

it('routes an actual local return failure through the GitHub entrypoint to setFailed', async () => {
  const f = await fixture('maven');
  await runStreamingPrepare(f.deps);
  await mkdir(f.home + '/data');
  await writeFile(f.home + '/data/a', 'body');
  const { NativeRoot } = await import('../../../src/cache/streaming/native/native'),
    rename = NativeRoot.prototype.renameAbsent;
  vi.spyOn(NativeRoot.prototype, 'renameAbsent').mockImplementation(async function (
    this: (typeof NativeRoot)['prototype'],
    ...args
  ) {
    if (args[1] === 'data') {
      throw new Error('return destination unavailable');
    }
    return rename.apply(this, args);
  });
  let complete!: (message: string) => void;
  const finished = new Promise<string>((resolve) => {
    complete = resolve;
  });
  const failed = vi.spyOn(f.host, 'setFailed').mockImplementation((message) => {
    complete(String(message));
  });
  const warning = vi.spyOn(f.host, 'warning');
  vi.doMock('../../../src/ci/github/host', () => ({ createGitHubHost: () => f.host }));
  vi.doMock('../../../src/ci/github/streaming', () => ({ gitHubStreamingFactories: () => f.post }));
  try {
    await import('../../../src/ci/github/maven/post');
    expect(await finished).toMatch(/return|retained/i);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
    expect(f.loadReport).not.toHaveBeenCalled();
    expect(f.sdk.calls.filter((c) => c.kind === 'save')).toHaveLength(1);
  } finally {
    vi.doUnmock('../../../src/ci/github/host');
    vi.doUnmock('../../../src/ci/github/streaming');
  }
});

it('publishes an unassigned aggregator snapshot without a false preservation warning', async () => {
  const f = await fixture('maven', {
    'job-mode': 'distributed-aggregator',
    'cache-partitions': JSON.stringify([{ id: 'data', publication: 'single-writer' }]),
  });
  await runStreamingPrepare(f.deps);
  await mkdir(path.join(f.home, 'data'), { recursive: true });
  await writeFile(path.join(f.home, 'data/local'), 'local');
  const warning = vi.spyOn(f.host, 'warning');
  expect((await runStreamingPost(f.post)).outcome).toBe('published');
  expect(warning).not.toHaveBeenCalled();
});

it.each(['cancel', 'report', 'sink-factory', 'sink-publish'] as const)(
  'reports a retained real worker package once despite later %s failure',
  async (stage) => {
    const f = await fixture('maven', { 'job-mode': 'distributed-worker' });
    await runStreamingPrepare(f.deps);
    await mkdir(f.home + '/data');
    await writeFile(f.home + '/data/a', 'body');
    const warning = vi.spyOn(f.host, 'warning'),
      controller = new AbortController();
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let packagePath = '',
      original: Buffer | undefined;
    f.artifacts.upload.mockImplementationOnce(async (_name, files) => {
      packagePath = files[0];
      original = await readFile(packagePath);
      started();
      await gate; // Raw backend cannot be cancelled while settling this upload.
      throw new Error('upload response lost');
    });
    const later = new Error(stage + ' failed');
    const pending = runStreamingPost({
      ...f.post,
      signal: controller.signal,
      loadReport:
        stage === 'report'
          ? async () => {
              throw later;
            }
          : f.post.loadReport,
      reportSink:
        stage === 'sink-factory'
          ? async () => {
              throw later;
            }
          : stage === 'sink-publish'
            ? async () => ({
                ...f.sink,
                publishSummary: async () => {
                  throw later;
                },
              })
            : f.post.reportSink,
    });
    const rejected = expect(pending).rejects.toThrow(
      stage === 'cancel' ? 'cancel publication' : later.message,
    );
    try {
      await entered;
      expect(captureLines(f)).toEqual([
        'Mammoth capture summary (complete):',
        expect.stringMatching(/data: captured=1 files\/4 logical bytes.*purge=skipped$/),
      ]);
      expect(original!.length).toBeGreaterThan(0);
      expect(warning).not.toHaveBeenCalled();
      if (stage === 'cancel') {
        controller.abort(new Error('cancel publication'));
      }
    } finally {
      release();
    }
    await rejected;
    expect(captureLines(f)).toHaveLength(2);
    expect(warning.mock.calls.map(([message]) => message)).toEqual([
      'Raw worker upload unconfirmed; retain immutable package at ' + packagePath,
    ]);
    expect(await readFile(packagePath)).toEqual(original);
    expect(f.artifacts.upload).toHaveBeenCalledTimes(1);
    expect(f.artifacts.objects.size).toBe(0);
    expect(f.artifacts.list).not.toHaveBeenCalled();
    expect(f.artifacts.get).not.toHaveBeenCalled();
    expect(f.artifacts.download).not.toHaveBeenCalled();
    const anchor = decodeInvocationAnchor(f.state.get(STREAMING_INVOCATION_STATE)!);
    if (anchor[0] !== 'streaming-lifecycle') {
      throw new Error('anchor');
    }
    const opened = await OpenedInvocation.open(anchor, f.budget);
    expect(opened.state[7]).toEqual(
      stage === 'cancel' ? null : ['outcome', 'abandoned', null, null, null],
    );
    expect(opened.state[4]).toBe(stage === 'cancel' ? 'post-active' : 'completed');
    if (stage === 'cancel') {
      expect(f.loadReport).not.toHaveBeenCalled();
    }
    if (stage === 'cancel' || stage === 'report' || stage === 'sink-factory') {
      expect(f.sink.publishSummary).not.toHaveBeenCalled();
    }
  },
);

it.each(['failure', 'cancel', 'analytics-disabled'] as const)(
  'reports bounded capture diagnostics in the Gradle worker %s path',
  async (mode) => {
    const f = await fixture('gradle', {
      'job-mode': 'distributed-worker',
      'cache-partitions': JSON.stringify([{ id: 'data', includes: ['data/**', 'caches/**'] }]),
    });
    await runStreamingPrepare(f.deps);
    const member = 'caches/9.9.2/kotlin-dsl/ic/unknown.bin';
    await mkdir(f.home + '/data', { recursive: true });
    await mkdir(path.dirname(f.home + '/' + member), { recursive: true });
    await writeFile(f.home + '/data/a', 'built');
    await writeFile(f.home + '/data/runtime.lock', 'retained worker lock');
    await writeFile(f.home + '/' + member, 'local only');
    const reason = new Error(mode + ' at index construction');
    const controller = new AbortController();
    const write = ObservationIndex.write;
    if (mode !== 'analytics-disabled') {
      vi.spyOn(ObservationIndex, 'write').mockImplementationOnce(async (...args) => {
        if (mode === 'failure') {
          throw reason;
        }
        const index = await write.apply(ObservationIndex, args);
        controller.abort(reason);
        return index;
      });
    }
    const post = runStreamingPost({
      ...f.post,
      signal: controller.signal,
      analytics: mode !== 'analytics-disabled',
    });
    if (mode === 'analytics-disabled') {
      expect((await post).outcome).toBe('worker-uploaded');
      expect(captureLines(f)).toEqual([]);
      // Partition groups need analytics; the omitted-file list is reported like the warning.
      expect(f.sink.publishLogGroup).toHaveBeenCalledExactlyOnceWith(
        'Mammoth omitted cache files',
        ['data: ' + member],
        expect.any(Function),
      );
    } else {
      await expect(post).rejects.toBe(reason);
      expect(captureLines(f)).toEqual([
        'Mammoth capture summary (partial):',
        expect.stringMatching(
          /captured=1 files\/5 logical bytes.*unsupported-layout=1 files, purge=skipped/,
        ),
      ]);
      expect(f.warning.mock.calls[0][0]).toContain('(partial capture)');
      expect(f.loadReport).not.toHaveBeenCalled();
      expect(f.artifacts.upload).not.toHaveBeenCalled();
    }
    expect(f.warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('data: ' + member));
    expect(await readFile(f.home + '/' + member, 'utf8')).toBe('local only');
    expect(await readFile(f.home + '/data/runtime.lock', 'utf8')).toBe('retained worker lock');
  },
);

it.each([true, false])(
  'fresh provider post keeps prepared family %s and retains local files without a sweep',
  async (enabled) => {
    const inputs = { 'dependency-cache-layer': String(enabled) };
    const f = await fixture('gradle', inputs);
    const presets = f.deps.buildToolAdapterFactory().getBuiltInPartitionPresets();
    const adapter = {
      ...f.deps.buildToolAdapterFactory(),
      getBuiltInPartitionPresets: () => presets.map((p) => ({ ...p, readOnlyLayer: true })),
    };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10000);
    const ready = await runStreamingPrepare({ ...f.deps, buildToolAdapterFactory: () => adapter });
    clock.mockRestore();
    if (!('anchor' in ready)) {
      throw new Error('fixture');
    }
    await mkdir(f.home + '/data', { recursive: true });
    await writeFile(f.home + '/data/old.jar', 'old');
    await utimes(f.home + '/data/old.jar', 1.234, 1.234);
    inputs['dependency-cache-layer'] = String(!enabled);
    const changed = normalizeSharedActionConfig(readGradleActionInputs(f.host), {
      phase: 'finalize',
      ciContext: f.ci,
      env: {},
    });
    expect(changed.dependencyCacheLayer).toBe(!enabled);
    const reopened = await OpenedInvocation.open(ready.anchor, f.budget);
    expect(reopened.store.codec.options.model.dependencyCacheLayer).toBe(enabled);
    const result = await runStreamingPost({ ...f.post, lifecycle: f.deps.lifecycle });
    expect(result.outcome).toBe('published');
    expect(await ready.store.root.stat('data/old.jar')).not.toBeNull();
  },
);

it.each(['model-policy', 'handoff-family'] as const)(
  'rejects inconsistent persisted %s before fresh-post capture or publication',
  async (kind) => {
    const f = await fixture('gradle', { 'dependency-cache-layer': 'true' });
    const ready = await runStreamingPrepare(f.deps);
    if (!('anchor' in ready)) {
      throw new Error('fixture');
    }
    const opened = await OpenedInvocation.open(ready.anchor, f.budget);
    const bindings = structuredClone(opened.bindings),
      state = structuredClone(opened.state);
    const reference = kind === 'model-policy' ? bindings[6] : state[6]!;
    const rows: Value[][] = (await readFile(ready.store.root.resolve(reference[2]), 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    if (kind === 'model-policy') {
      expect(rows[1][3]).toBe('retain-dependencies');
      rows[1].pop();
    } else {
      rows[0][5] = 'mammoth-s1-gradle-' + '0'.repeat(64);
    }
    const digest = new Digest('local-' + reference[1]);
    for (const row of rows.slice(0, -1)) {
      digest.update(row);
    }
    rows.at(-1)![2] = digest.digest();
    const bytes = Buffer.concat(rows.map((row) => encodeRecord(row)));
    await writeFile(ready.store.root.resolve(reference[2]), bytes);
    const next = ['ref', reference[1], reference[2], bytes.length, rawSha(bytes)];
    if (kind === 'model-policy') {
      bindings[6] = next as (typeof bindings)[6];
      const encoded = encodeRecord(bindings);
      await writeFile(ready.store.root.resolve(state[5][2]), encoded);
      state[5] = ['ref', 'bindings', state[5][2], encoded.length, rawSha(encoded)];
    } else {
      state[6] = next as (typeof state)[6];
    }
    await writeFile(
      ready.store.root.resolve(ready.store.prefix + 'state.json'),
      encodeRecord(state),
    );
    const capture = vi.spyOn(observationCapture, 'captureObservations');
    await expect(runStreamingPost({ ...f.post, lifecycle: f.deps.lifecycle })).rejects.toThrow(
      /model identity|stream header/,
    );
    expect(capture).not.toHaveBeenCalled();
    expect(f.backend).not.toHaveBeenCalled();
    expect(f.removeHooks).not.toHaveBeenCalled();
    expect(f.sdk.calls.filter((call) => call.kind === 'save')).toHaveLength(0);
  },
);

it.each(['gradle', 'maven'] as const)(
  'preserves cancelled-work semantics for ordinary %s post',
  async (tool) => {
    const f = await fixture(tool);
    await runStreamingPrepare(f.deps);
    const abort = new AbortController();
    abort.abort(new Error('normal work cancelled'));
    const capture = vi.spyOn(observationCapture, 'captureObservations');
    await expect(
      runStreamingPost({ ...f.post, lifecycle: f.deps.lifecycle, signal: abort.signal }),
    ).rejects.toThrow('normal work cancelled');
    expect(capture).not.toHaveBeenCalled();
    expect(f.backend).not.toHaveBeenCalled();
    expect(f.removeHooks).not.toHaveBeenCalled();
  },
);

it('restores unchanged partitions after one custom partition changes, and republishes', async () => {
  const partitions = (includes: string[]) =>
    JSON.stringify([{ id: 'extra', includes, publication: 'single-writer' }]);
  const first = await fixture('maven', { 'cache-partitions': partitions(['extra/**']) });
  await runStreamingPrepare(first.deps);
  await mkdir(path.join(first.home, 'data'), { recursive: true });
  await mkdir(path.join(first.home, 'extra'), { recursive: true });
  await writeFile(path.join(first.home, 'data/a'), 'data');
  await writeFile(path.join(first.home, 'extra/x'), 'extra');
  expect((await runStreamingPost(first.post)).outcome).toBe('published');
  const saves = () => first.sdk.calls.filter((c) => c.kind === 'save').length,
    initial = saves();
  expect(initial).toBe(3);

  const second = await fixture('maven', {
    'cache-partitions': partitions(['extra/**', 'more/**']),
  });
  const shared = async () => first.sdk.backend;
  await runStreamingPrepare({ ...second.deps, cacheBackend: shared });
  expect(second.outputs.get('cache-family-key')).toBe(first.outputs.get('cache-family-key'));
  expect(second.outputs.get('base-cache-restore-status')).toBe('current-lineage-partial-hit');
  expect(await readFile(path.join(second.home, 'data/a'), 'utf8')).toBe('data');
  await expect(readFile(path.join(second.home, 'extra/x'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  await mkdir(path.join(second.home, 'extra'), { recursive: true });
  await writeFile(path.join(second.home, 'extra/x'), 'rebuilt');
  expect((await runStreamingPost({ ...second.post, cacheBackend: shared })).outcome).toBe(
    'published',
  );
  // The changed partition's object and the new generation; `data` reuses its object.
  expect(saves() - initial).toBe(2);
});
