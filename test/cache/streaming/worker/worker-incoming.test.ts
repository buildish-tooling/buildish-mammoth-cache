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

import { mkdir, writeFile, readFile, rmdir, chmod, utimes } from 'node:fs/promises';
import { parentPath } from '../../../../src/cache/streaming/codec/paths';
import { afterEach, expect, it, vi } from 'vitest';
import {
  completeFixture,
  completeArchive,
  cleanupCompleteFixtures,
  initializeCompleteFixture,
} from './worker-complete-fixtures';
import { mergeWorkerArchives } from '../../../../src/cache/streaming/worker/worker-merge';
import {
  acceptWorkerMerge,
  installWorkerMerge,
} from '../../../../src/cache/streaming/worker/worker-incoming';
import { tuple, type Value } from '../../../../src/cache/streaming/codec/encoding';
import { WorkerStage } from '../../../../src/cache/streaming/worker/worker-stage';
import { LocalCodec } from '../../../../src/cache/streaming/store/local-schema';
import { OwnedStore } from '../../../../src/cache/streaming/store/owned-store';
import { resolveModel } from '../../../../src/cache/streaming/codec/model';
const results: Awaited<ReturnType<typeof mergeWorkerArchives>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of results.splice(0)) {
    await r.dispose();
  }
  await cleanupCompleteFixtures();
});
async function merge(...args: Parameters<typeof mergeWorkerArchives>) {
  const result = await mergeWorkerArchives(...args);
  results.push(result);
  return result;
}
const signal = () => new AbortController().signal;
async function activity(f: Awaited<ReturnType<typeof completeFixture>>, q: Value) {
  const rows: Value[] = [];
  for await (const row of f.store.rows(q, 'activity', { budget: f.budget, partition: null })) {
    if (!['local-stream', 'local-end'].includes(String(tuple(row.value)[0]))) {
      rows.push(row.value);
    }
  }
  return rows;
}
it('unions usage, suppresses selected upserts and installs through the real install executor without hashing selected bodies again', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A', 'B']);
  const a = await completeArchive(f, 'A', { 'data/x': 'same' }, ['data/read', 'data/hit']),
    b = await completeArchive(f, 'B', { 'data/x': 'same', 'data/hit': 'hit' }, [
      'data/read',
      'data/other',
    ]);
  const logs: string[] = [];
  const result = await merge(f.store, [a, b], {
      budget: f.budget,
      ordinaryOrder: ['A', 'B'],
      ordinaryPolicy: 'strict',
    }),
    hashBefore = f.store.root.work.bodyHashCalls,
    accepted = await acceptWorkerMerge(f.store, result, f.budget, signal(), {
      now: () => 0,
      info: (message) => logs.push(message),
    });
  expect(logs.filter((message) => message.includes('Finished '))).toEqual([
    'Mammoth: Finished worker staging publication after 00:00.000 (success).',
    'Mammoth: Finished worker native validation and index construction after 00:00.000 (success).',
    'Mammoth: Finished worker selected activity preparation after 00:00.000 (success).',
    'Mammoth: Finished worker merge retirement after 00:00.000 (success).',
  ]);
  expect(accepted.incoming[0].nativeRoot).toBe(f.store.prefix + 'install/data');
  expect(accepted.work.activityDirectoryListings).toBe(0);
  expect(accepted.work.activityIndexDirectories).toBe(2);
  expect(await f.store.root.stat('data/x')).toBe(null);
  const rows = await activity(f, accepted.activity);
  expect(rows).toContainEqual(['upsert', 'x', 'data']);
  expect(rows).toContainEqual(['upsert', 'hit', 'data']);
  expect(rows.filter((r) => tuple(r)[0] === 'used' && tuple(r)[1] === 'read')).toHaveLength(1);
  expect(rows).not.toContainEqual(['used', 'hit', 'data']);
  expect(f.store.root.work.bodyHashCalls).toBe(hashBefore);
  await installWorkerMerge(f.store, accepted, f.budget);
  expect(await readFile(f.store.root.resolve('data/x'), 'utf8')).toBe('same');
  expect(await readFile(f.store.root.resolve('data/hit'), 'utf8')).toBe('hit');
  expect(tuple(await f.store.state())[4]).toBe('prepare-pending');
  expect(f.budget.retained).toBe(0);
});

it('reuses ordinary activity for a complete sweep when every selected usage projection qualifies', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A', 'B']);
  const a = await completeArchive(
    f,
    'A',
    { 'data/upsert': 'new' },
    ['data/read'],
    {},
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const b = await completeArchive(
    f,
    'B',
    {},
    ['data/read'],
    {},
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const merged = await merge(f.store, [a, b], {
    budget: f.budget,
    ordinaryOrder: ['A', 'B'],
    ordinaryPolicy: 'strict',
    sweep: { generationKey: 'selected', force: false },
  });
  const accepted = await acceptWorkerMerge(f.store, merged, f.budget);
  try {
    expect(accepted.sweep).toEqual({ mode: 'complete', activity: null });
    const rows = await activity(f, accepted.activity);
    expect(rows).toContainEqual(['used', 'read', 'data']);
    expect(rows).toContainEqual(['upsert', 'upsert', 'data']);
    expect(accepted.work.activityIndexDirectories).toBe(2);
    expect(accepted.work.activityDirectoryListings).toBe(0);
  } finally {
    await accepted.dispose();
  }
});

it('keeps selected upserts and snapshot-only writer usage in a forced sweep', async () => {
  const f = await completeFixture('gradle', 'default', true);
  const order = ['A', 'B', 'C'];
  await initializeCompleteFixture(f, order);
  const a = await completeArchive(
    f,
    'A',
    {},
    ['data/valid'],
    {},
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const b = await completeArchive(
    f,
    'B',
    { 'data/overlay-upsert': 'keep' },
    ['data/partial'],
    {},
    {
      incompleteUsage: true,
    },
  );
  const c = await completeArchive(
    f,
    'C',
    { 'data/other-upsert': 'keep' },
    ['data/other'],
    {},
    {
      sweep: ['sweep-usage', 'different', 1, 2, ['data']],
    },
  );
  const writer = await completeArchive(
    f,
    'writer',
    { 'data/ignored': 'outside ordinary order' },
    ['data/writer-read'],
    { state: { 'state/snapshot': 'authoritative' } },
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const merged = await merge(f.store, [a, b, c, writer], {
    budget: f.budget,
    ordinaryOrder: order,
    ordinaryPolicy: 'strict',
    snapshots: [{ partition: 'state', job: 'writer', required: false }],
    sweep: { generationKey: 'selected', force: true },
  });
  const accepted = await acceptWorkerMerge(f.store, merged, f.budget);
  try {
    expect(accepted.sweep?.mode).toBe('forced');
    expect(accepted.generationMismatches).toEqual(['C']);
    expect(accepted.incompleteUsage).toBe(true);
    const ordinary = await activity(f, accepted.activity);
    expect(ordinary).toContainEqual(['used', 'partial', 'data']);
    expect(ordinary).toContainEqual(['used', 'other', 'data']);
    expect(ordinary).not.toContainEqual(['used', 'writer-read', 'data']);
    const sweep = await activity(f, accepted.sweep!.activity!);
    for (const name of ['valid', 'writer-read']) {
      expect(sweep).toContainEqual(['used', name, 'data']);
    }
    for (const name of ['partial', 'other']) {
      expect(sweep).not.toContainEqual(['used', name, 'data']);
    }
    for (const name of ['overlay-upsert', 'other-upsert']) {
      expect(sweep).toContainEqual(['upsert', name, 'data']);
    }
    expect(sweep).not.toContainEqual(['upsert', 'ignored', 'data']);
    expect(sweep).toContainEqual(['upsert', 'snapshot', 'state']);
  } finally {
    await accepted.dispose();
  }
});

it('keeps matching reads from a partially restored Maven worker without granting full coverage', async () => {
  const f = await completeFixture('maven');
  const hard = ['.mammoth/**'];
  f.model = resolveModel(
    [
      'model',
      1,
      'maven',
      hard,
      [
        ['data', ['repository/**/*.jar'], hard, 'aggregate', null, 'default', 0],
        ['other', ['repository/**/*.pom'], hard, 'aggregate', null, 'default', 0],
      ],
    ],
    'partial-sweep-',
    1,
  );
  f.store = await OwnedStore.bind(
    f.root,
    new LocalCodec({ ...f.store.codec.options, model: f.model }),
  );
  await initializeCompleteFixture(f, ['A']);
  const base = 'repository/g/a/1';
  const cold = 'repository/g/b/1';
  const worker = await completeArchive(
    f,
    'A',
    {},
    [base + '/a.jar', base + '/a.pom', cold + '/b.pom'],
    {},
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const merged = await merge(f.store, [worker], {
    budget: f.budget,
    ordinaryOrder: ['A'],
    ordinaryPolicy: 'strict',
    sweep: { generationKey: 'selected', force: true },
  });
  const accepted = await acceptWorkerMerge(f.store, merged, f.budget);
  try {
    expect(accepted.sweep?.mode).toBe('forced');
    expect(await activity(f, accepted.activity)).toContainEqual(['used', 'a.pom', 'other']);
    const sweep = await activity(f, accepted.sweep!.activity!);
    expect(sweep).toContainEqual(['used', 'a.jar', 'data']);
    expect(sweep).toContainEqual(['unit-open', 'maven-directory', base, 'direct', 'used']);
    expect(sweep).not.toContainEqual(['used', 'a.pom', 'other']);
    expect(sweep).not.toContainEqual(['dir-open', cold]);
  } finally {
    await accepted.dispose();
  }
});

it('keeps ordinary merge when snapshot-only usage conflicts with the sweep usage topology', async () => {
  const f = await completeFixture('gradle', 'default', true);
  await initializeCompleteFixture(f, ['A']);
  const a = await completeArchive(
    f,
    'A',
    { 'data/upsert': 'ordinary' },
    ['data/x'],
    {},
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const writer = await completeArchive(
    f,
    'writer',
    {},
    ['data/x/child'],
    { state: { 'state/snapshot': 'authoritative' } },
    {
      sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
    },
  );
  const merged = await merge(f.store, [a, writer], {
    budget: f.budget,
    ordinaryOrder: ['A'],
    ordinaryPolicy: 'strict',
    snapshots: [{ partition: 'state', job: 'writer', required: false }],
    sweep: { generationKey: 'selected', force: true },
  });
  const accepted = await acceptWorkerMerge(f.store, merged, f.budget);
  try {
    expect(accepted.sweep).toBeNull();
    expect(await activity(f, accepted.activity)).toContainEqual(['used', 'x', 'data']);
    const installed = await installWorkerMerge(f.store, accepted, f.budget);
    expect(await readFile(f.store.root.resolve('data/upsert'), 'utf8')).toBe('ordinary');
    expect(installed.map((snapshot) => snapshot.partition)).toEqual(['state']);
    await Promise.all(installed.map((snapshot) => snapshot.retire()));
  } finally {
    await accepted.dispose();
  }
});

it.each([2, 8])(
  'bounds index work for %s changed directories sharing a parent during a divergent sweep',
  async (count) => {
    const f = await completeFixture();
    await initializeCompleteFixture(f, ['A', 'B']);
    const files = Object.fromEntries(
      Array.from({ length: count }, (_, i) => ['data/shared/d' + i + '/x', 'x']),
    );
    const a = await completeArchive(
      f,
      'A',
      files,
      [],
      {},
      {
        sweep: ['sweep-usage', 'selected', 1, 2, ['data']],
      },
    );
    const b = await completeArchive(f, 'B', {}, ['data/shared/read']);
    const merged = await merge(f.store, [a, b], {
      budget: f.budget,
      ordinaryOrder: ['A', 'B'],
      ordinaryPolicy: 'strict',
      sweep: { generationKey: 'selected', force: true },
    });
    const accepted = await acceptWorkerMerge(f.store, merged, f.budget);
    try {
      expect(accepted.sweep?.activity).toBeTruthy();
      expect(accepted.work.activityDirectoryListings).toBe(0);
      expect(accepted.work.activityIndexDirectories).toBe(2 * (count + 3));
    } finally {
      await accepted.dispose();
    }
  },
);
it('suppresses whole workspace usage including absent winner members before complete-unit replacement', async () => {
  const f = await completeFixture(),
    root = 'caches/transforms-4/' + 'a'.repeat(32),
    files = {
      [root + '/metadata.bin']: 'm',
      [root + '/results.bin']: 'r',
      [root + '/transformed/winner']: 'winner',
    };
  await mkdir(f.store.root.resolve(root + '/transformed'), { recursive: true });
  await writeFile(f.store.root.resolve(root + '/transformed/stale'), 'old');
  await initializeCompleteFixture(f, ['A', 'B']);
  const a = await completeArchive(f, 'A', files),
    b = await completeArchive(f, 'B', {}, [
      root + '/metadata.bin',
      root + '/results.bin',
      root + '/transformed/absent',
    ]);
  const result = await merge(f.store, [a, b], {
      budget: f.budget,
      ordinaryOrder: ['A', 'B'],
      ordinaryPolicy: 'strict',
    }),
    accepted = await acceptWorkerMerge(f.store, result, f.budget),
    rows = await activity(f, accepted.activity);
  expect(rows.some((r) => tuple(r)[0] === 'used')).toBe(false);
  await installWorkerMerge(f.store, accepted, f.budget);
  expect(await f.store.root.stat(root + '/transformed/stale')).toBe(null);
  expect(await readFile(f.store.root.resolve(root + '/transformed/winner'), 'utf8')).toBe('winner');
  expect(f.budget.retained).toBe(0);
});
it('retains independent snapshot copies across authoritative installation including an empty partition', async () => {
  const f = await completeFixture('gradle', 'default', true);
  await mkdir(f.store.root.resolve('other'), { recursive: true });
  await writeFile(f.store.root.resolve('other/stale'), 'old');
  await initializeCompleteFixture(f, ['A']);
  const a = await completeArchive(f, 'A', { 'data/a': 'a' }, [], {
      state: { 'state/x': 'x' },
      other: {},
    }),
    result = await merge(f.store, [a], {
      budget: f.budget,
      ordinaryOrder: ['A'],
      ordinaryPolicy: 'strict',
      snapshots: [
        { partition: 'state', job: 'A', required: true },
        { partition: 'other', job: 'A', required: true },
      ],
    }),
    accepted = await acceptWorkerMerge(f.store, result, f.budget);
  expect(accepted.snapshots).toHaveLength(0);
  const installed = await installWorkerMerge(f.store, accepted, f.budget);
  expect(installed.map((s) => s.partition).sort()).toEqual(['other', 'state']);
  const retained = installed.find((s) => s.partition === 'state')!;
  expect(retained.nativeRoot.startsWith(f.store.prefix + 'snapshots/')).toBe(true);
  expect(await f.store.root.stat('other/stale')).toBe(null);
  expect(await readFile(f.store.root.resolve('state/x'), 'utf8')).toBe('x');
  expect(await readFile(f.store.root.resolve(retained.nativeRoot + '/state/x'), 'utf8')).toBe('x');
  // The installed file is copied back: the snapshot never shares an inode with the live tree.
  const live = (await f.store.root.stat('state/x'))!,
    kept = (await f.store.root.stat(retained.nativeRoot + '/state/x'))!;
  expect(kept[4]).not.toBe(live[4]);
  expect([kept[5], kept[6], kept[8]]).toEqual([live[5], live[6], live[8]]);
  for (const snapshot of installed) {
    await snapshot.verify(signal());
  }
  await accepted.dispose();
  await Promise.all(installed.map((s) => s.retire()));
  expect(f.budget.retained).toBe(0);
});
it.each(['file', 'directory'])(
  'rejects changed selected %s identity and rolls back unpublished install roots',
  async (kind) => {
    const f = await completeFixture();
    await initializeCompleteFixture(f, ['A']);
    const a = await completeArchive(f, 'A', { 'data/x': 'x', 'data/empty': null }),
      result = await merge(f.store, [a], {
        budget: f.budget,
        ordinaryOrder: ['A'],
        ordinaryPolicy: 'strict',
      }),
      part = result.partitions[0];
    if (kind === 'file') {
      await writeFile(f.store.root.resolve(part.nativeRoot + '/data/x'), 'tampered');
    } else {
      await rmdir(f.store.root.resolve(part.nativeRoot + '/data/empty'));
      await mkdir(f.store.root.resolve(part.nativeRoot + '/data/empty'));
    }
    const logs: string[] = [];
    await expect(
      acceptWorkerMerge(f.store, result, f.budget, signal(), {
        now: () => 0,
        info: (message) => logs.push(message),
      }),
    ).rejects.toThrow(/Selected worker/);
    expect(logs).toContain(
      'Mammoth: Finished worker native validation and index construction after 00:00.000 (failed).',
    );
    expect(logs).toContain(
      'Mammoth: Finished worker acceptance failure cleanup after 00:00.000 (success).',
    );
    expect(await f.store.root.stat('data/x')).toBe(null);
    expect(await f.store.root.stat(f.store.prefix + 'install/data')).toBe(null);
    expect(f.budget.retained).toBe(0);
  },
);
it('preserves valid partial installation without creating replay authority', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A']);
  const a = await completeArchive(f, 'A', { 'data/a': 'a', 'data/b': 'b' }),
    result = await merge(f.store, [a], {
      budget: f.budget,
      ordinaryOrder: ['A'],
      ordinaryPolicy: 'strict',
    }),
    accepted = await acceptWorkerMerge(f.store, result, f.budget);
  const spy = vi.spyOn(f.store, 'fail').mockImplementation(async (point) => {
    if (point === 'install-source-renamed') {
      throw new Error('interrupted install');
    }
  });
  await expect(installWorkerMerge(f.store, accepted, f.budget)).rejects.toThrow('interrupted');
  spy.mockRestore();
  expect(await f.store.readFixed(f.store.prefix + 'install-intent.json')).toBe(null);
  await result.dispose();
  await expect(installWorkerMerge(f.store, accepted, f.budget)).rejects.toThrow();
  expect(await readFile(f.store.root.resolve('data/a'), 'utf8')).toBe('a');
  expect(await readFile(f.store.root.resolve('data/b'), 'utf8')).toBe('b');
  expect(f.budget.retained).toBe(0);
});

it.each(['selected-file', 'selected-directory'])(
  'suppresses usage with incompatible %s topology before actual install',
  async (kind) => {
    const f = await completeFixture();
    await initializeCompleteFixture(f, ['A', 'B', 'C']);
    const selected: Record<string, string> =
        kind === 'selected-file' ? { 'data/x': 'file' } : { 'data/x/child': 'child' },
      used = kind === 'selected-file' ? ['data/x/child'] : ['data/x'];
    const a = await completeArchive(f, 'A', selected),
      b = await completeArchive(f, 'B', {}, used),
      c = await completeArchive(
        f,
        'C',
        {},
        kind === 'selected-file' ? ['data/read'] : ['data/x/old'],
      ),
      result = await merge(f.store, [a, b, c], {
        budget: f.budget,
        ordinaryOrder: ['A', 'B', 'C'],
        ordinaryPolicy: 'strict',
      }),
      accepted = await acceptWorkerMerge(f.store, result, f.budget),
      rows = await activity(f, accepted.activity);
    expect(rows).not.toContainEqual(['used', kind === 'selected-file' ? 'child' : 'x', 'data']);
    if (kind === 'selected-directory') {
      expect(rows).toContainEqual(['used', 'old', 'data']);
    }
    await installWorkerMerge(f.store, accepted, f.budget);
    expect(
      await readFile(
        f.store.root.resolve(kind === 'selected-file' ? 'data/x' : 'data/x/child'),
        'utf8',
      ),
    ).toBe(kind === 'selected-file' ? 'file' : 'child');
    expect(f.budget.retained).toBe(0);
  },
);
it('suppresses direct Maven usage without suppressing independent descendant coordinate usage', async () => {
  const f = await completeFixture('maven');
  await initializeCompleteFixture(f, ['A', 'B']);
  const base = 'repository/g/a/1/',
    a = await completeArchive(f, 'A', {
      [base + 'a.jar']: 'jar',
      [base + '_remote.repositories']: 'origin',
    }),
    b = await completeArchive(f, 'B', {}, [base + 'absent.jar', base + 'child/used.jar']);
  const result = await merge(f.store, [a, b], {
      budget: f.budget,
      ordinaryOrder: ['A', 'B'],
      ordinaryPolicy: 'strict',
    }),
    accepted = await acceptWorkerMerge(f.store, result, f.budget),
    rows = await activity(f, accepted.activity);
  expect(rows).not.toContainEqual(['used', 'absent.jar', 'data']);
  expect(rows).toContainEqual(['used', 'used.jar', 'data']);
  await installWorkerMerge(f.store, accepted, f.budget);
  expect(await readFile(f.store.root.resolve(base + 'a.jar'), 'utf8')).toBe('jar');
  expect(f.budget.retained).toBe(0);
});
it('rejects cross-channel Maven publication claims before incoming install authority', async () => {
  const f = await completeFixture('maven'),
    hard = ['.mammoth/**'];
  f.model = resolveModel(
    [
      'model',
      1,
      'maven',
      hard,
      [
        ['data', ['repository/**/*.jar'], hard, 'aggregate', null, 'default', 0],
        [
          'origins',
          ['repository/**/_remote.repositories'],
          hard,
          'single-writer',
          'A',
          'default',
          0,
        ],
      ],
    ],
    'mixed-',
    1,
  );
  f.store = await OwnedStore.bind(
    f.root,
    new LocalCodec({ ...f.store.codec.options, model: f.model }),
  );
  await initializeCompleteFixture(f, ['B']);
  const base = 'repository/g/a/1/',
    a = await completeArchive(f, 'A', {}, [], {
      origins: { [base + '_remote.repositories']: 'origin' },
    }),
    b = await completeArchive(f, 'B', { [base + 'a.jar']: 'jar' }),
    result = await merge(f.store, [a, b], {
      budget: f.budget,
      ordinaryOrder: ['B'],
      ordinaryPolicy: 'strict',
      snapshots: [{ partition: 'origins', job: 'A', required: true }],
    });
  await expect(acceptWorkerMerge(f.store, result, f.budget)).rejects.toThrow(
    'Mixed Maven publication',
  );
  expect(await f.store.root.stat(f.store.prefix + 'install/data')).toBe(null);
  expect(f.budget.retained).toBe(0);
});
it('rejects unexplained root ctime changes before attributing its own publication rename', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A']);
  const a = await completeArchive(f, 'A', { 'data/x': 'x' }),
    result = await merge(f.store, [a], {
      budget: f.budget,
      ordinaryOrder: ['A'],
      ordinaryPolicy: 'strict',
    }),
    part = result.partitions[0],
    original = part.rootNative!;
  let changed = false;
  const publish = result.stage.publish.bind(result.stage);
  const spy = vi.spyOn(result.stage, 'publish').mockImplementation(async (...args) => {
    if (args[0] === 'install' && !changed) {
      changed = true;
      await chmod(f.store.root.resolve(part.nativeRoot), 0o555);
      await chmod(f.store.root.resolve(part.nativeRoot), original[6] & 0o777);
    }
    return publish(...args);
  });
  try {
    await expect(acceptWorkerMerge(f.store, result, f.budget)).rejects.toThrow(
      'root changed before publication',
    );
    expect(changed).toBe(true);
  } finally {
    spy.mockRestore();
  }
  expect(await f.store.root.stat('data/x')).toBe(null);
  expect(await f.store.root.stat(f.store.prefix + 'install/data')).toBe(null);
  expect(f.budget.retained).toBe(0);
});
it('returns no accepted result after post-adopt cleanup failure and preserves unclaimed published sources', async () => {
  const f = await completeFixture('gradle', 'default', true);
  await initializeCompleteFixture(f, ['A']);
  const a = await completeArchive(f, 'A', { 'data/x': 'x' }, [], {
      state: { 'state/y': 'y' },
      other: {},
    }),
    result = await merge(f.store, [a], {
      budget: f.budget,
      ordinaryOrder: ['A'],
      ordinaryPolicy: 'strict',
      snapshots: [
        { partition: 'state', job: 'A', required: true },
        { partition: 'other', job: 'A', required: true },
      ],
    });
  const adopt = WorkerStage.prototype.adopt,
    dispose = WorkerStage.prototype.dispose;
  let adopted = false,
    injected = false;
  const aSpy = vi.spyOn(WorkerStage.prototype, 'adopt').mockImplementation(function (
      this: WorkerStage,
    ) {
      adopt.call(this);
      if (this === result.stage) {
        adopted = true;
      }
    }),
    dSpy = vi.spyOn(WorkerStage.prototype, 'dispose').mockImplementation(async function (
      this: WorkerStage,
    ) {
      if (this === result.stage && adopted && !injected) {
        injected = true;
        throw new Error('post-adopt cleanup failure');
      }
      await dispose.call(this);
    });
  try {
    await expect(acceptWorkerMerge(f.store, result, f.budget)).rejects.toThrow(
      'Worker merge cleanup failed',
    );
    expect(injected).toBe(true);
  } finally {
    aSpy.mockRestore();
    dSpy.mockRestore();
  }
  expect(await f.store.root.stat('data/x')).toBe(null);
  expect(await f.store.readFixed(f.store.prefix + 'install-intent.json')).toBe(null);
  expect(await readFile(f.store.root.resolve(f.store.prefix + 'install/data/data/x'), 'utf8')).toBe(
    'x',
  );
  // Selected snapshots are only built by the install, so none exist before authority.
  expect(await f.store.root.stat(f.store.prefix + 'snapshots')).toBe(null);
  expect(f.budget.retained).toBe(0);
});

it('rejects opposing usage-only shapes with no selected payload authority before live installation', async () => {
  const f = await completeFixture();
  await initializeCompleteFixture(f, ['A', 'B', 'C']);
  const a = await completeArchive(f, 'A', { 'data/a': 'a' }),
    b = await completeArchive(f, 'B', {}, ['data/x']),
    c = await completeArchive(f, 'C', {}, ['data/x/child']),
    result = await merge(f.store, [a, b, c], {
      budget: f.budget,
      ordinaryOrder: ['A', 'B', 'C'],
      ordinaryPolicy: 'strict',
    });
  await expect(acceptWorkerMerge(f.store, result, f.budget)).rejects.toThrow(/colliding/);
  expect(await f.store.root.stat(f.store.prefix + 'install/data')).toBe(null);
  expect(f.budget.retained).toBe(0);
});
it('borrows one original index directory for activity with no native listings as input units grow', async () => {
  for (const count of [2, 8]) {
    const f = await completeFixture();
    await initializeCompleteFixture(f, ['A']);
    const entries = Object.fromEntries(
        Array.from({ length: count }, (_, i) => ['data/d' + i + '/x', 'x']),
      ),
      a = await completeArchive(f, 'A', entries),
      result = await merge(f.store, [a], {
        budget: f.budget,
        ordinaryOrder: ['A'],
        ordinaryPolicy: 'strict',
      }),
      accepted = await acceptWorkerMerge(f.store, result, f.budget);
    expect(accepted.work.activityDirectoryListings).toBe(0);
    expect(accepted.work.activityIndexDirectories).toBe(count + 2);
    await accepted.dispose();
    expect(f.budget.retained).toBe(0);
  }
});
it('adopts a staged worker snapshot and copies back only installed files', async () => {
  const counts: { stats: number; opens: number; renames: number }[] = [];
  for (const width of [8, 32]) {
    const f = await completeFixture('gradle', 'default', true);
    await initializeCompleteFixture(f, ['A']);
    const files: Record<string, string> = {};
    for (let unit = 0; unit < width; unit++) {
      for (let n = 0; n < 3; n++) {
        files[`state/shared/u${String(unit).padStart(3, '0')}/d/${n}`] = 'body';
      }
    }
    const a = await completeArchive(f, 'A', {}, [], { state: files }),
      result = await merge(f.store, [a], {
        budget: f.budget,
        ordinaryOrder: ['A'],
        ordinaryPolicy: 'strict',
        snapshots: [{ partition: 'state', job: 'A', required: true }],
      }),
      accepted = await acceptWorkerMerge(f.store, result, f.budget);
    // A present home equal to the archive except one file: install moves only that file.
    const staged = (await f.store.root.stat(f.store.prefix + 'install/state'))!;
    for (const [path, body] of Object.entries(files)) {
      await mkdir(f.store.root.resolve(parentPath(path)), { recursive: true });
      const file = f.store.root.resolve(path);
      await writeFile(file, path.endsWith('u000/d/0') ? 'old' : body, { mode: 0o644 });
      await utimes(file, 1, 1);
    }
    const directories = new Set<string>();
    for (const path of Object.keys(files)) {
      for (let dir = parentPath(path); dir; dir = parentPath(dir)) {
        directories.add(dir);
      }
    }
    for (const dir of directories) {
      await chmod(f.store.root.resolve(dir), staged[6] & 0o777);
    }
    const kept = (await f.store.root.stat(f.store.prefix + 'install/state/state/shared/u001/d/0'))!,
      before = { ...f.store.root.work },
      installed = await installWorkerMerge(f.store, accepted, f.budget);
    counts.push({
      stats: f.store.root.work.stats - before.stats,
      opens: f.store.root.work.opens - before.opens,
      renames: f.store.root.work.renames - before.renames,
    });
    const [snapshot] = installed;
    expect(await readFile(f.store.root.resolve('state/shared/u000/d/0'), 'utf8')).toBe('body');
    expect(
      await readFile(f.store.root.resolve(snapshot.nativeRoot + '/state/shared/u000/d/0'), 'utf8'),
    ).toBe('body');
    // Untouched staged files move with the root; the installed one is a copy.
    const adopted = (await f.store.root.stat(snapshot.nativeRoot + '/state/shared/u001/d/0'))!,
      copied = (await f.store.root.stat(snapshot.nativeRoot + '/state/shared/u000/d/0'))!,
      live = (await f.store.root.stat('state/shared/u000/d/0'))!;
    expect(adopted[4]).toBe(kept[4]);
    expect(copied[4]).not.toBe(live[4]);
    await snapshot.verify(signal());
    await accepted.dispose();
    await snapshot.retire();
  }
  // Per unit (two directories, three files): install's stats plus one owned lstat per entry
  // and per directory close; opens and renames do not grow.
  expect(counts[1].stats - counts[0].stats).toBe(24 * 14);
  expect(counts[1].renames).toBe(counts[0].renames);
  expect(counts[1].opens).toBe(counts[0].opens);
});
