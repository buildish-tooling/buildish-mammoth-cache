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

import { afterEach, expect, it, vi } from 'vitest';
import {
  completeFixture,
  completeArchive,
  cleanupCompleteFixtures,
  initializeCompleteFixture,
} from './worker-complete-fixtures';
import {
  mergeWorkerArchives,
  type WorkerMergeResult,
} from '../../../../src/cache/streaming/worker/worker-merge';
import { acceptWorkerMerge } from '../../../../src/cache/streaming/worker/worker-incoming';
import { WorkerNativeIndex } from '../../../../src/cache/streaming/worker/worker-native';
import { MetadataInstallContext } from '../../../../src/cache/streaming/metadata/metadata-install-context';
import { WorkerSpool } from '../../../../src/cache/streaming/worker/worker-spool';
import * as nativeWalk from '../../../../src/cache/streaming/native/native-walk';
import {
  DirectoryBreadthError,
  WorkingBudget,
} from '../../../../src/cache/streaming/codec/working-budget';
import { readdir } from 'node:fs/promises';
const results: WorkerMergeResult[] = [],
  indexes: WorkerNativeIndex[] = [],
  contexts: MetadataInstallContext[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const context of contexts.splice(0)) {
    await context.dispose();
  }
  for (const index of indexes.splice(0)) {
    await index.dispose();
  }
  for (const result of results.splice(0)) {
    await result.dispose();
  }
  await cleanupCompleteFixtures();
});
const signal = () => new AbortController().signal;
async function merged(f: Awaited<ReturnType<typeof completeFixture>>, body = 'body') {
  const archive = await completeArchive(f, 'A', {
    'data/shared/a': { body, mode: 0o755, time: 1234 },
  });
  const result = await mergeWorkerArchives(f.store, [archive], {
    budget: f.budget,
    ordinaryOrder: ['A'],
    ordinaryPolicy: 'strict',
  });
  results.push(result);
  return result;
}
async function published(
  f: Awaited<ReturnType<typeof completeFixture>>,
  kind: 'install' | 'snapshot' = 'install',
) {
  const result = await merged(f),
    parts = await result.stage.publish(kind, signal()),
    index = await WorkerNativeIndex.capture(f.store, parts, f.budget, signal());
  indexes.push(index);
  return { result, parts, index };
}
it('indexes the final staging from its facts without walks, readback or body hashes', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A']);
  const result = await merged(f);
  const walks = vi.spyOn(nativeWalk, 'walkNative'),
    before = { ...f.store.root.work };
  const accepted = await acceptWorkerMerge(f.store, result, f.budget);
  // Mammoth-owned staging (threat model §5b): the index comes from the staging facts.
  expect(f.store.root.work.nativeWalks - before.nativeWalks).toBe(0);
  expect(f.store.root.work.nativeListings - before.nativeListings).toBe(0);
  expect(walks).not.toHaveBeenCalled();
  expect(f.store.root.work.bodyHashCalls - before.bodyHashCalls).toBe(0);
  const receipt = accepted.incoming[0];
  receipt.assertBound(f.store);
  expect(receipt.upstream.kind).toBe('verified-worker');
  async function checkHashFree(offset: number): Promise<void> {
    const { indexedNode, indexedEntries } =
      await import('../../../../src/cache/streaming/install/install-index');
    const lease = await indexedNode(receipt.context.scratch, offset);
    try {
      expect(lease.node[4]).toBeNull();
      for await (const edge of indexedEntries(receipt.context.scratch, lease.node)) {
        await checkHashFree(edge[2]);
      }
    } finally {
      lease.release();
    }
  }
  await checkHashFree(receipt.index);
  expect(accepted.work.activityDirectoryListings).toBe(0);
  expect(accepted.work.activityIndexDirectories).toBe(3);
  const native = (await f.store.root.stat(receipt.nativeRoot + '/data/shared/a'))!;
  expect(BigInt(native[8]) / 1000000n).toBe(1234n);
  if (process.platform !== 'win32') {
    expect(native[6] & 0o777).toBe(0o755);
  }
  await accepted.dispose();
  expect(f.budget.retained).toBe(0);
});

it('transfers original shared scratch only for genuine completed merge and exact original published install parts', async () => {
  const f = await completeFixture(),
    g = await completeFixture(),
    { result, index } = await published(f);
  const other = await merged(f, 'other'),
    sourceRoot = index.root('data'),
    scratch = index.scratch;
  const claim = (store = f.store, merge = result, budget = f.budget, max = 100000) =>
    MetadataInstallContext.fromWorkerNative(store, index, merge, {
      budget,
      maxDirectoryEntries: max,
    });
  expect(() => claim(f.store, { ...result })).toThrow('merge inputs');
  expect(() => claim(f.store, other)).toThrow('projection');
  expect(() => claim(g.store)).toThrow('Unavailable');
  expect(() => claim(f.store, result, new WorkingBudget())).toThrow('policy');
  expect(() => claim(f.store, result, f.budget, 999)).toThrow('policy');
  const context = claim();
  contexts.push(context);
  expect(context.scratch).toBe(scratch);
  expect(context.source('data')!.index).toBe(sourceRoot);
  expect(context.source('data')!.upstream.kind).toBe('verified-worker');
  expect(() => claim()).toThrow('Unavailable');
  expect(() =>
    WorkerNativeIndex.assert(Object.create(WorkerNativeIndex.prototype), f.store),
  ).toThrow('Unavailable');
  const receipt = context.source('data')!;
  await context.dispose();
  expect(() => receipt.assertBound(f.store)).toThrow('closed');
  await result.dispose();
  await other.dispose();
  expect(f.budget.retained).toBe(0);
});
it('does not turn independently published snapshot stage metadata into worker install provenance', async () => {
  const f = await completeFixture(),
    { result, index } = await published(f, 'snapshot');
  expect(() =>
    MetadataInstallContext.fromWorkerNative(f.store, index, result, { budget: f.budget }),
  ).toThrow('projection');
});
it('revokes worker authorization when stage disposal begins even if owned spool cleanup fails', async () => {
  const f = await completeFixture(),
    { result, index } = await published(f);
  const dispose = WorkerSpool.prototype.dispose,
    failure = new Error('blocked stage disposal');
  let injected = false;
  const spy = vi.spyOn(WorkerSpool.prototype, 'dispose').mockImplementation(async function (
    this: WorkerSpool,
  ) {
    if (!injected) {
      injected = true;
      throw failure;
    }
    await dispose.call(this);
  });
  await expect(result.stage.dispose()).rejects.toThrow();
  spy.mockRestore();
  expect(() =>
    MetadataInstallContext.fromWorkerNative(f.store, index, result, { budget: f.budget }),
  ).toThrow('projection');
});
it('indexes exactly the published staging tree and its native identities', async () => {
  const f = await completeFixture();
  const archive = await completeArchive(f, 'A', {
    'data/a': 'a',
    'data/b/c': 'c',
    'data/b/d/e': 'e',
    'data/b/f': 'f',
    'data/empty': null,
    'data/g': 'g',
  });
  const result = await mergeWorkerArchives(f.store, [archive], {
    budget: f.budget,
    ordinaryOrder: ['A'],
    ordinaryPolicy: 'strict',
  });
  results.push(result);
  const parts = await result.stage.publish('install', signal()),
    index = await WorkerNativeIndex.capture(f.store, parts, f.budget, signal());
  indexes.push(index);
  const { sameNative } = await import('../../../../src/cache/streaming/native/native');
  const seen: string[] = [];
  async function check(offset: number, path: string): Promise<void> {
    const lease = await index.node(offset),
      node = lease.node;
    try {
      expect(node[2]).toBe(path);
      const native = (await f.store.root.stat(index.nativeRoot('data') + (path && '/' + path)))!;
      expect(sameNative(node[3] as never, native, true)).toBe(true);
      seen.push(node[1] + ':' + path);
      if (node[1] !== 'directory') {
        return;
      }
      const names: string[] = [];
      for await (const edge of index.children(node)) {
        names.push(String(edge[0]));
        await check(edge[2] as number, path ? path + '/' + edge[0] : String(edge[0]));
      }
      const listed = await readdir(
        f.store.root.resolve(index.nativeRoot('data') + (path && '/' + path)),
      );
      expect(names.sort()).toEqual(listed.sort());
    } finally {
      lease.release();
    }
  }
  await check(index.root('data'), '');
  expect(seen.sort()).toEqual(
    [
      'directory:',
      'directory:data',
      'file:data/a',
      'directory:data/b',
      'file:data/b/c',
      'directory:data/b/d',
      'file:data/b/d/e',
      'file:data/b/f',
      'directory:data/empty',
      'file:data/g',
    ].sort(),
  );
});
it('keeps the directory breadth limit for the final staging index', async () => {
  const f = await completeFixture();
  const archive = await completeArchive(f, 'A', { 'data/a': 'a', 'data/b': 'b' });
  const result = await mergeWorkerArchives(f.store, [archive], {
    budget: f.budget,
    ordinaryOrder: ['A'],
    ordinaryPolicy: 'strict',
  });
  results.push(result);
  const parts = await result.stage.publish('install', signal());
  await expect(WorkerNativeIndex.capture(f.store, parts, f.budget, signal(), 1)).rejects.toThrow(
    DirectoryBreadthError,
  );
});
