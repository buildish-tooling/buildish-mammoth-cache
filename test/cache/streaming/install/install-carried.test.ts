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
import { readFile, symlink } from 'node:fs/promises';
import { installFixture } from '../install-fixture';
import { freezeInstallPlan } from '../install-plan-fixture';
import type { Value } from '../../../../src/cache/streaming/codec/encoding';
import { resolveModel } from '../../../../src/cache/streaming/codec/model';
import { createMetadataGeneration } from '../../../../src/cache/streaming/metadata/metadata-base-records';
import { MetadataInstallContext } from '../../../../src/cache/streaming/metadata/metadata-install-context';
import { freezeMetadataInstallPlan } from '../../../../src/cache/streaming/install/install-plan';
import { executeInstall } from '../../../../src/cache/streaming/install/install-execute';
import { installCurrentRows } from '../../../../src/cache/streaming/install/install-current';
import type { CarriedTree } from '../../../../src/cache/streaming/install/install-carried';

type Fixture = Awaited<ReturnType<typeof installFixture>>;

const fixtures: Fixture[] = [];
const contexts: MetadataInstallContext[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const context of contexts.splice(0)) {
    await context.dispose();
  }
  for (const f of fixtures.splice(0)) {
    await f.close();
  }
});
async function fixture(options: Parameters<typeof installFixture>[1] = {}) {
  const f = await installFixture('gradle', options);
  fixtures.push(f);
  await f.store.initialize(f.bindings);
  return f;
}
// Path → kind and identity; atime is never compared, and a walk's closing row repeats its open.
function facts(rows: readonly Value[]) {
  const out = new Map<string, unknown>();
  for (const value of rows) {
    const row = value as readonly Value[];
    if (row[0] === 'dir-close') {
      continue;
    }
    if (row[0] === 'parent-child') {
      out.set('protected:' + String(row[1]) + '/' + String(row[2]), row);
      continue;
    }
    const native = [...(row[2] as Value[])];
    native[7] = null;
    out.set(String(row[1]), [row[0] === 'dir-open' ? 'directory' : 'file', native]);
  }
  return out;
}
async function collect(rows: AsyncIterable<Value>) {
  const out: Value[] = [];
  for await (const row of rows) {
    out.push(row);
  }
  return out;
}
// Expanding every intact directory reproduces the walk exactly.
async function* taken(f: Fixture, carried: CarriedTree, expand = async () => true) {
  for await (const row of carried.take(f.store, expand, { budget: f.budget })) {
    yield row.value;
  }
}
async function expectWalked(f: Fixture, carried: CarriedTree | undefined) {
  expect(carried).toBeDefined();
  const rows = await collect(taken(f, carried!));
  const walked = await collect(installCurrentRows(f.store, { budget: f.budget }));
  expect(facts(rows)).toEqual(facts(walked));
  expect(rows.filter((row) => (row as Value[])[0] === 'dir-open')).toHaveLength(
    walked.filter((row) => (row as Value[])[0] === 'dir-open').length,
  );
  await expect(collect(taken(f, carried!))).rejects.toThrow('already consumed');
}

it('carries the tree an install leaves: inserts, replacements, snapshot merges and deletes', async () => {
  const f = await fixture();
  await f.files('', {
    'data/keep/a': 'a',
    'data/keep/untouched/u': 'u',
    'data/replaced/r': 'r',
    'state/s1': 's1',
    'state/s2': 's2',
    'other/z': 'unowned',
  });
  if (process.platform !== 'win32') {
    await symlink('a', f.store.root.resolve('data/keep/link'));
  }
  const plan = await freezeInstallPlan(
    f.store,
    [
      await f.incoming('data', {
        'data/keep/a': 'a2',
        'data/replaced/r': 'r2',
        'data/new/deep/b': 'b',
      }),
      await f.incoming('state', { 'state/s1': 'changed', 'state/s3': 's3' }),
    ],
    f.budget,
  );
  const before = f.store.root.work.nativeWalks;
  const carried = await executeInstall(f.store, plan, f.budget, { carry: true });
  expect(f.store.root.work.nativeWalks).toBe(before);
  expect(await readFile(f.store.root.resolve('state/s1'), 'utf8')).toBe('changed');
  expect(await f.store.root.stat('state/s2')).toBeNull();
  await expectWalked(f, carried);
  expect(f.budget.retained).toBe(0);
});

it('carries a cold install through new parents and an unchanged root', async () => {
  const f = await fixture();
  const plan = await freezeInstallPlan(
    f.store,
    [await f.incoming('data', { 'data/x/y/z': 'z', 'caches/c': 'c' })],
    f.budget,
  );
  await expectWalked(f, await executeInstall(f.store, plan, f.budget, { carry: true }));

  const again = await freezeInstallPlan(
    f.store,
    [await f.incoming('data', { 'data/x/y/z': 'z' })],
    f.budget,
  );
  await expectWalked(f, await executeInstall(f.store, again, f.budget, { carry: true }));
});

async function baseThenNext(carry: boolean) {
  const f = await fixture();
  await f.files('', { 'data/old': 'old', 'state/s': 's' });
  const base = await freezeInstallPlan(
    f.store,
    [
      await f.incoming('data', { 'data/base/a': 'a' }),
      await f.incoming('state', { 'state/s': 'S' }),
    ],
    f.budget,
  );
  const carried = await executeInstall(f.store, base, f.budget, { carry });
  const offers = [
    await f.incoming('data', { 'data/base/a': 'A', 'data/worker/w': 'w' }),
    await f.incoming('state', { 'state/t': 't' }),
  ];
  const walks = f.store.root.work.nativeWalks;
  const next = await freezeInstallPlan(f.store, offers, f.budget, { current: carried });
  const planWalks = f.store.root.work.nativeWalks - walks;
  await executeInstall(f.store, next, f.budget);
  expect(await readFile(f.store.root.resolve('data/base/a'), 'utf8')).toBe('A');
  expect(await readFile(f.store.root.resolve('data/worker/w'), 'utf8')).toBe('w');
  expect(await readFile(f.store.root.resolve('data/old'), 'utf8')).toBe('old');
  expect(await f.store.root.stat('state/s')).toBeNull();
  expect(await readFile(f.store.root.resolve('state/t'), 'utf8')).toBe('t');
  if (carried) {
    await expect(collect(taken(f, carried))).rejects.toThrow('already consumed');
  }
  expect(f.budget.retained).toBe(0);
  return planWalks;
}
it('plans the next install from the carried tree without walking the live root', async () => {
  // Planning still walks each offered staging tree; only the live-root walk goes away.
  expect((await baseThenNext(false)) - (await baseThenNext(true))).toBe(1);
});

async function intactInstall(carry: boolean) {
  const hard = ['.mammoth/**', '**/*.lock'];
  const model = resolveModel(
    ['model', 1, 'gradle', hard, [['data', ['caches/**'], hard, 'aggregate', null, 'default', 0]]],
    'carried-intact-',
    1,
  );
  const f = await fixture({ model }),
    workspace = 'caches/8.7/kotlin-dsl/accessors/' + 'b'.repeat(32);
  await f.files('', { 'caches/8.7/kotlin-dsl/accessors/keep.lock': 'protected' });
  const offer = await f.incoming('data', {
    [workspace + '/classes/file']: 'class',
    [workspace + '/sources/file']: 'source',
    [workspace + '/metadata.bin']: 'metadata',
    'caches/plain/p': 'p',
  });
  const hash = 'b'.repeat(64);
  const context = await MetadataInstallContext.discover(
    f.store,
    createMetadataGeneration(
      model,
      hash,
      hash,
      hash,
      [['object', 'data', offer.reference]],
      [['data']],
    ),
    [{ partition: 'data', root: offer.objectRoot }],
    { budget: f.budget, baseSourceMode: 'trusted-boundaries' },
  );
  contexts.push(context);
  const plan = await freezeMetadataInstallPlan(f.store, context, f.budget);
  const before = f.store.root.work.nativeWalks,
    carried = await executeInstall(f.store, plan, f.budget, { carry });
  return { f, model, carried, workspace, walks: f.store.root.work.nativeWalks - before };
}
it('carries intact directories a trusted base placed without walking them', async () => {
  const plain = await intactInstall(false),
    carried = await intactInstall(true);
  expect(carried.walks).toBe(plain.walks);
  const rows: { value: Value; intact?: string }[] = [];
  for await (const row of carried.carried!.take(carried.f.store, async () => false, {
    budget: carried.f.budget,
  })) {
    rows.push(row);
  }
  // The accessor workspace and the trusted plain directory stay intact nodes.
  expect(rows.filter((row) => row.intact).map((row) => (row.value as Value[])[1])).toEqual([
    'caches/8.7/kotlin-dsl/accessors/' + 'b'.repeat(32),
    'caches/plain',
  ]);
});
it('walks an intact directory once a full expansion is requested', async () => {
  const carried = await intactInstall(true);
  await expectWalked(carried.f, carried.carried);
});
// A worker-like install after a trusted base: intact directories are walked only when the
// plan reads below them.
async function intactThenNext(entries: Record<string, string>) {
  const { f, model, carried, workspace } = await intactInstall(true);
  const offer = await f.incoming('data', entries);
  const hash = 'c'.repeat(64);
  const context = await MetadataInstallContext.discover(
    f.store,
    createMetadataGeneration(
      model,
      hash,
      hash,
      hash,
      [['object', 'data', offer.reference]],
      [['data']],
    ),
    [{ partition: 'data', root: offer.objectRoot }],
    { budget: f.budget },
  );
  contexts.push(context);
  const walks = f.store.root.work.nativeWalks;
  const plan = await freezeMetadataInstallPlan(f.store, context, f.budget, { current: carried });
  const planWalks = f.store.root.work.nativeWalks - walks;
  await executeInstall(f.store, plan, f.budget);
  for (const [path, body] of Object.entries(entries)) {
    expect(await readFile(f.store.root.resolve(path), 'utf8')).toBe(body);
  }
  expect(await readFile(f.store.root.resolve(workspace + '/metadata.bin'), 'utf8')).toBe(
    'metadata',
  );
  expect(await readFile(f.store.root.resolve('caches/plain/p'), 'utf8')).toBe('p');
  expect(f.budget.retained).toBe(0);
  return planWalks;
}
it('plans past intact directories the next install does not reach', async () => {
  expect(await intactThenNext({ 'caches/other/q': 'q' })).toBe(0);
});
it('walks an intact directory the next install writes into', async () => {
  expect(await intactThenNext({ 'caches/plain/n': 'n' })).toBe(1);
});
it('walks an intact directory below a workspace the next install replaces', async () => {
  // Same workspace root: its unit deletes stale entries, so the old one is walked.
  const workspace = 'caches/8.7/kotlin-dsl/accessors/' + 'b'.repeat(32);
  expect(
    await intactThenNext({
      [workspace + '/classes/file']: 'class',
      [workspace + '/sources/file']: 'source',
      [workspace + '/metadata.bin']: 'metadata',
    }),
  ).toBe(1);
});

it('rejects a placed root that is not the selected source', async () => {
  const f = await fixture();
  const plan = await freezeInstallPlan(
    f.store,
    [await f.incoming('data', { 'data/a': 'a' })],
    f.budget,
  );
  const native = await import('../../../../src/cache/streaming/native/native');
  const real = native.sameRename;
  vi.spyOn(native, 'sameRename').mockImplementation((a, b) =>
    new Error().stack!.includes('install-carried.ts') ? false : real(a, b),
  );
  await expect(executeInstall(f.store, plan, f.budget, { carry: true })).rejects.toThrow(
    'not the selected source',
  );
  expect(f.budget.retained).toBe(0);
});
