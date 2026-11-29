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

import { chmod, utimes } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { installFixture } from '../install-fixture';
import { installCurrentRows } from '../../../../src/cache/streaming/install/install-current';
import type { InstallScratch } from '../../../../src/cache/streaming/install/install-scratch';
import { buildObservedInstallIndex } from '../../../../src/cache/streaming/install/install-index';
import {
  selectInstall,
  type Selection,
} from '../../../../src/cache/streaming/install/install-selection';
import type { GenerationEntry } from '../../../../src/cache/streaming/codec/native-records';
import type { FixtureIncoming } from '../install-plan-fixture';
import { MetadataInstallContext } from '../../../../src/cache/streaming/metadata/metadata-install-context';
import {
  createMetadataDescriptor,
  createMetadataGeneration,
} from '../../../../src/cache/streaming/metadata/metadata-base-records';
import type { Value } from '../../../../src/cache/streaming/codec/encoding';
// Windows directory modes reflect only the read-only attribute, which 0o500 sets.
const OTHER_ROOT_MODE = process.platform === 'win32' ? 0o500 : 0o700;
const fixtures: Awaited<ReturnType<typeof installFixture>>[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.close();
  }
});
async function fixture(tool: 'gradle' | 'maven' = 'gradle') {
  const f = await installFixture(tool);
  fixtures.push(f);
  return f;
}
async function select(
  f: Awaited<ReturnType<typeof installFixture>>,
  inputs: FixtureIncoming[],
  beforeSelect?: (scratch: InstallScratch) => void,
  signal?: AbortSignal,
) {
  const beforeReads = f.store.root.work.readBytes - f.store.root.work.scratchReadBytes,
    signalValue = signal ?? new AbortController().signal;
  const entries: GenerationEntry[] = f.model.partitions.map((p) => [
    'object',
    p[0],
    inputs.find((input) => input.partition === p[0])?.reference ??
      createMetadataDescriptor(f.model, [
        f.model.family,
        f.model.compatibility.get(p[0])!,
        p[0],
        'a'.repeat(64),
        'b'.repeat(64),
        'c'.repeat(64),
      ]).reference,
  ]);
  const generation = createMetadataGeneration(
    f.model,
    'a'.repeat(64),
    'b'.repeat(64),
    'c'.repeat(64),
    entries,
    f.model.partitions.map((p) => [p[0]]),
  );
  const context = await MetadataInstallContext.discover(
    f.store,
    generation,
    inputs.map((input) => ({ partition: input.partition, root: input.objectRoot })),
    { budget: f.budget },
  );
  const scratch = context.scratch;
  try {
    let ordinal = 0;
    const old = await buildObservedInstallIndex(
      scratch,
      f.model,
      null,
      signalValue,
      async (accept) => {
        for await (const value of installCurrentRows(f.store, { budget: f.budget })) {
          await accept({ value, start: ordinal, end: ++ordinal, record: ordinal });
        }
      },
    );
    const sources = inputs.map((input) => ({
      partition: f.model.partitions.findIndex((p) => p[0] === input.partition),
      root: context.source(input.partition)!.index,
    }));
    beforeSelect?.(scratch);
    const renames = f.store.root.work.renames,
      root = await selectInstall(scratch, f.model, old, sources, signal),
      ops: Selection[] = [];
    async function visit(offset: number) {
      const record = await scratch.record(offset);
      try {
        const node = record.value as Selection;
        if (node[1] === 'operation') {
          ops.push(node);
        } else {
          for await (const value of scratch.rows(node[8], node[9])) {
            await visit(Number((value as Value[])[2]));
          }
        }
      } finally {
        record.release();
      }
    }
    if (root !== null) {
      await visit(root);
    }
    expect(f.store.root.work.renames).toBe(renames);
    expect(f.store.root.work.readBytes - f.store.root.work.scratchReadBytes - beforeReads).toBe(
      inputs.reduce((sum, i) => sum + i.reference[3], 0),
    );
    return ops;
  } finally {
    await context.dispose();
    expect(f.budget.retained).toBe(0);
  }
}
it('keeps untouched aggregate files and excludes protected snapshot siblings', async () => {
  const f = await fixture();
  await f.files('', { 'data/keep': 'old', 'state/stale': 'old', 'state/keep.lock': 'protected' });
  const ops = await select(f, [
    await f.incoming('data', { 'data/new': 'new' }),
    await f.incoming('state', { 'state/new': 'new' }),
  ]);
  expect(ops.map((o) => [o[2], o[5] === null ? 'delete' : 'upsert'])).toEqual([
    ['data/new', 'upsert'],
    ['state/new', 'upsert'],
    ['state/stale', 'delete'],
  ]);
});
it('coarsens a complete snapshot when the current root has another mode', async () => {
  const f = await fixture();
  await f.files('', { 'state/old/a': 'old', 'state/old/b': 'old' });
  await chmod(f.store.root.resolve('state'), OTHER_ROOT_MODE);
  const ops = await select(f, [await f.incoming('state', { 'state/new/a': 'new' })]);
  expect(ops.map((o) => [o[2], o[3], o[7]])).toEqual([
    ['state', 'directory', ['snapshot', 'state', 'partition']],
  ]);
});
it('merges a present snapshot entry by entry and keeps files with equal size, mode and mtime ms', async () => {
  const f = await fixture();
  await f.files('', {
    'state/same/a': 'same',
    'state/same/b': 'same',
    'state/rewritten': 'old!',
    'state/touched': 'same',
    'state/mode': 'same',
    'state/stale/x': 'old',
  });
  const incoming = await f.incoming('state', {
    'state/same/a': 'same',
    'state/same/b': 'same',
    'state/rewritten': 'new!',
    'state/touched': 'same',
    'state/mode': 'same',
    'state/fresh/y': 'new',
  });
  const at = (root: string, path: string, seconds: number) =>
    utimes(f.store.root.resolve(root ? root + '/' + path : path), seconds, seconds);
  for (const path of [
    'state/same/a',
    'state/same/b',
    'state/rewritten',
    'state/touched',
    'state/mode',
  ]) {
    await at('', path, 1000.0001);
    // Same millisecond, different nanoseconds: the snapshot copy sets times with float seconds.
    await at(incoming.nativeRoot, path, path === 'state/touched' ? 1000.002 : 1000.0004);
  }
  // Windows file modes reflect only the read-only attribute.
  await chmod(
    f.store.root.resolve(incoming.nativeRoot + '/state/mode'),
    process.platform === 'win32' ? 0o400 : 0o600,
  );
  await chmod(f.store.root.resolve('state/mode'), 0o644);
  const ops = await select(f, [incoming]);
  // A same-size rewrite within the same millisecond is accepted as unchanged.
  expect(ops.map((o) => [o[2], o[3], o[5] === null ? 'delete' : 'place'])).toEqual([
    ['state/fresh', 'directory', 'place'],
    ['state/mode', 'file', 'place'],
    ['state/stale', 'directory', 'delete'],
    ['state/touched', 'file', 'place'],
  ]);
  expect(ops.every((o) => o[7]![0] === 'snapshot')).toBe(true);
});
it('selects only changed units of a shared snapshot directory', async () => {
  const counts: number[] = [];
  for (const width of [8, 32]) {
    const f = await fixture();
    const current: Record<string, string> = {},
      desired: Record<string, string> = {};
    for (let unit = 0; unit < width; unit++) {
      for (let n = 0; n < 3; n++) {
        const path = `state/shared/u${String(unit).padStart(3, '0')}/${n}`;
        current[path] = 'body';
        desired[path] = unit === 0 && n === 0 ? 'longer' : 'body';
      }
    }
    await f.files('', current);
    const incoming = await f.incoming('state', desired);
    for (const path of Object.keys(current)) {
      await utimes(f.store.root.resolve(path), 1000, 1000);
      await utimes(f.store.root.resolve(incoming.nativeRoot + '/' + path), 1000, 1000);
    }
    counts.push((await select(f, [incoming])).length);
  }
  expect(counts).toEqual([1, 1]);
});
it('an explicit empty snapshot deletes complete owned stale trees', async () => {
  const f = await fixture();
  await f.files('', { 'state/sub/stale': 'old', 'data/keep': 'old' });
  const ops = await select(f, [await f.incoming('state', {})]);
  expect(ops).toHaveLength(1);
  expect(ops[0][2]).toBe('state');
  expect(ops[0][5]).toBeNull();
});
it('selects opposite file/directory replacements without losing protected siblings', async () => {
  const f = await fixture();
  await f.files('', { 'state/a/x': 'old', 'state/b': 'old', 'state/keep.lock': 'protected' });
  const ops = await select(f, [
    await f.incoming('state', { 'state/a': 'new', 'state/b/y': 'new' }),
  ]);
  expect(ops.map((o) => [o[2], o[3]])).toEqual([
    ['state/a', 'file'],
    ['state/b', 'directory'],
  ]);
});
it('preserves existing nonempty directories for aggregate empty-directory presence', async () => {
  const f = await fixture();
  await f.files('', { 'data/empty/retained': 'old' });
  expect(await select(f, [await f.incoming('data', { 'data/empty': null })])).toEqual([]);
});
it('rejects replacing a directory that contains protected native members', async () => {
  const f = await fixture();
  await f.files('', { 'data/target/keep.lock': 'protected' });
  await expect(select(f, [await f.incoming('data', { 'data/target': 'new' })])).rejects.toThrow(
    'wholly owned',
  );
});
it('keeps an indivisible workspace complete while preserving its excluded lock', async () => {
  const f = await fixture(),
    root = 'caches/transforms-4/' + 'a'.repeat(32);
  await f.files('', { [root + '/stale']: 'old', [root + '/keep.lock']: 'protected' });
  const ops = await select(f, [
    await f.incoming('data', {
      [root + '/metadata.bin']: 'm',
      [root + '/results.bin']: 'r',
      [root + '/transformed/new']: 'new',
    }),
  ]);
  expect(ops.some((o) => o[2] === root + '/stale' && o[5] === null)).toBe(true);
  expect(ops.every((o) => o[7]?.[0] === 'artifact-transform' && o[7]?.[1] === root)).toBe(true);
});

it('removes stale workspace descendants when desired subdirectory is empty but an excluded lock survives', async () => {
  const f = await fixture(),
    root = 'caches/transforms-4/' + 'b'.repeat(32);
  await f.files('', {
    [root + '/transformed/stale']: 'old',
    [root + '/transformed/keep.lock']: 'protected',
  });
  const ops = await select(f, [
    await f.incoming('data', {
      [root + '/metadata.bin']: 'm',
      [root + '/results.bin']: 'r',
      [root + '/transformed']: null,
    }),
  ]);
  expect(ops.some((o) => o[2] === root + '/transformed/stale' && o[5] === null)).toBe(true);
  expect(ops.every((o) => !o[2].endsWith('keep.lock'))).toBe(true);
});
it.each(['final-append', 'no-op-read'] as const)(
  'rejects terminal cancellation at %s instead of returning a selector',
  async (where) => {
    const f = await fixture(),
      controller = new AbortController();
    const inputs = where === 'final-append' ? [await f.incoming('data', { 'data/a': 'new' })] : [];
    await expect(
      select(
        f,
        inputs,
        (scratch) => {
          if (where === 'final-append') {
            const append = scratch.append.bind(scratch);
            vi.spyOn(scratch, 'append').mockImplementation(async (value, owner) => {
              const at = await append(value, owner);
              if (
                Array.isArray(value) &&
                value[0] === 'candidate' &&
                value[1] === 'branch' &&
                value[2] === ''
              ) {
                controller.abort(new Error('cancel terminal selection'));
              }
              return at;
            });
          } else {
            const record = scratch.record.bind(scratch);
            vi.spyOn(scratch, 'record').mockImplementation(async (at) => {
              const lease = await record(at);
              controller.abort(new Error('cancel terminal selection'));
              return lease;
            });
          }
        },
        controller.signal,
      ),
    ).rejects.toThrow('cancel terminal selection');
  },
);

it('selects complete Maven direct files while preserving nested coordinates and transient locks', async () => {
  const f = await fixture('maven'),
    root = 'repository/g/artifact/1';
  await f.files('', {
    [root + '/old.jar']: 'stale',
    [root + '/keep.lock']: 'transient',
    [root + '/child/nested.jar']: 'preserved',
  });
  const ops = await select(f, [await f.incoming('data', { [root + '/new.jar']: 'new' })]);
  expect(ops.map((o) => [o[2], o[5] === null ? 'delete' : 'upsert'])).toEqual([
    [root + '/new.jar', 'upsert'],
    [root + '/old.jar', 'delete'],
  ]);
  expect(
    ops.every(
      (o) => o[7]?.[0] === 'maven-directory' && o[7]?.[1] === root && o[7]?.[2] === 'direct',
    ),
  ).toBe(true);
});
