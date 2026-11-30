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

import { symlink, utimes, writeFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { executeFixtureGc as executeGc } from '../observation-fixtures';
import { captureFixtureObservations as captureObservations } from '../observation-fixtures';
import { PartitionSummaries } from '../../../../src/cache/streaming/observation/partition-summaries';
import { InstallScratch } from '../../../../src/cache/streaming/install/install-scratch';
import { NativeReadPhase } from '../../../../src/cache/streaming/native/native-read-phase';
import * as nativeWalk from '../../../../src/cache/streaming/native/native-walk';
import { resolveModel } from '../../../../src/cache/streaming/codec/model';
import { tuple, type Value } from '../../../../src/cache/streaming/codec/encoding';
import {
  activity,
  bindingsRef,
  deletion,
  localStatus,
  observationFixture,
} from '../observation-fixtures';
const fixtures: Awaited<ReturnType<typeof observationFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    await f.close();
  }
});
async function fixture(...args: Parameters<typeof observationFixture>) {
  const f = await observationFixture(...args);
  fixtures.push(f);
  return f;
}
async function old(f: Awaited<ReturnType<typeof fixture>>, path: string, body = 'x') {
  await f.files('', { [path]: body });
  await utimes(f.store.root.resolve(path), 1.234, 1.234);
}
it('captures once with complete protected projections, frozen decisions and no body read before pointer', async () => {
  const f = await fixture();
  await old(f, 'data/a');
  await old(f, 'data/b');
  await old(f, 'data/kept.lock');
  const read = vi.spyOn(NativeReadPhase.prototype, 'read'),
    before = await f.store.root.stat('data/a');
  const summaries = new PartitionSummaries(f.model, f.budget);
  const out = await captureObservations(f.store, { budget: f.budget, summaries }),
    values: Value[] = [];
  expect(summaries.snapshot()[0]).toMatchObject({ capturedFiles: 2, logicalBytes: 2n });
  summaries.dispose();
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      values.push(v);
    },
  );
  expect(out.work.listings).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(await f.store.root.stat('data/a')).toEqual(before);
  expect(await f.store.root.stat('data/b')).not.toBeNull();
  // Protected entries have no stream row; the index keeps them from capture's spool.
  expect(values.some((v) => tuple(v)[0] === 'child')).toBe(false);
  const data = await out.index!.directory('data'),
    children: Value[] = [];
  try {
    for await (const child of out.index!.children(data.node)) {
      children.push(child);
    }
  } finally {
    data.release();
  }
  expect(children).toContainEqual([
    'observed-child',
    'kept.lock',
    'file',
    expect.any(String),
    expect.any(String),
    null,
    0,
  ]);
  expect(values.filter((v) => tuple(v)[0] === 'file').map((v) => tuple(v).slice(1, 3))).toEqual([
    ['a', 'data'],
    ['b', 'data'],
  ]);
  expect(values.filter((v) => tuple(v)[0] === 'file').every((v) => deletion(v) === 'delete')).toBe(
    true,
  );
  const state = await f.store.state();
  expect(localStatus(state)).toBe('post-active');
  // Slot 6 is the handoff reference; the observation stream is a different reference.
  expect(tuple(state)[6]).not.toEqual(out.reference);
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
it('reports actual omitted Kotlin DSL members while admitting recognized units and classpath snapshots', async () => {
  const f = await fixture('gradle', { excluded: ['data/pruned/**'] });
  const dsl = 'caches/9.9.2/kotlin-dsl';
  const admitted = {
    [dsl + '/scripts/' + 'a'.repeat(32) + '/metadata.bin']: 'script',
    [dsl + '/scripts/' + 'a'.repeat(32) + '/classes/member.class']: 'class',
    [dsl + '/accessors/' + 'b'.repeat(32) + '-PS/classes.jar']: 'accessor',
    [dsl + '/ic/' + 'c'.repeat(32) + '/outputs/Build_gradle.class']: 'out',
    [dsl + '/ic/' + 'c'.repeat(32) + '/sources/build.gradle.kts']: 'src',
    [dsl + '/classpath-snapshots/snapshots/' + 'd'.repeat(32) + '.abi']: 'abi',
  };
  const unknown = [
    dsl + '/accessors/loose.member',
    dsl + '/scripts/auxiliary.member',
    dsl + '/ic/cache.bin',
  ];
  const housekeeping = dsl + '/gc.properties';
  await f.files('', {
    ...admitted,
    ...Object.fromEntries(unknown.map((path) => [path, 'local'])),
    [housekeeping]: 'marker',
    'data/pruned/nested/file': 'never inspected',
    'data/runtime.lock': 'excluded',
    'unmanaged/file': 'unowned',
  });
  const summaries = new PartitionSummaries(f.model, f.budget);
  const info = vi.fn(),
    warning = vi.fn();
  try {
    const out = await captureObservations(f.store, {
      budget: f.budget,
      summaries,
      onCaptureInfo: info,
      onWarning: warning,
    });
    const files: string[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (v) => {
        if (tuple(v)[0] === 'file') {
          files.push(String(tuple(v)[1]));
        }
      },
    );
    expect(files.sort()).toEqual(
      Object.keys(admitted)
        .map((p) => p.slice(p.lastIndexOf('/') + 1))
        .sort(),
    );
    expect(warning).toHaveBeenCalledTimes(1);
    const examples = warning.mock.calls[0][0];
    for (const path of unknown) {
      expect(examples).toContain('data: ' + path);
      expect(await f.store.root.stat(path)).not.toBeNull();
    }
    expect(examples).not.toContain('gc.properties');
    expect(await f.store.root.stat(housekeeping)).not.toBeNull();
    const text = info.mock.calls.flat().join('\n');
    expect(text).toContain('captured=6 files/28 logical bytes');
    expect(text).toContain(
      'observed-excluded=4 files/0 directories/0 other entries, housekeeping=1 files, unsupported-layout=3 files',
    );
    expect(text).toContain('Unattributed: observed-excluded=2 files/1 directories/0 other entries');
    expect(text).toContain('pruned=1 directories (descendant counts unknown)');
    expect(text).not.toContain('nested');
  } finally {
    summaries.dispose();
  }
});

it('keeps essential layout warnings for capture callers without a summary collector', async () => {
  const f = await fixture('gradle');
  const path = 'caches/9.9.2/kotlin-dsl/ic/actual.file';
  await f.files('', { [path]: 'local only' });
  const warning = vi.fn();
  await captureObservations(f.store, { budget: f.budget, onWarning: warning });
  expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('data: ' + path));
});

it('promotes direct Maven siblings together while keeping nested coordinate decisions independent', async () => {
  const f = await fixture('maven', {}, [
    ['dir-open', ''],
    ['dir-open', 'repository'],
    ['dir-open', 'repository/g'],
    ['dir-open', 'repository/g/a'],
    ['dir-open', 'repository/g/a/1'],
    ['unit-open', 'maven-directory', 'repository/g/a/1', 'direct', 'used'],
    ['used', 'a.jar', 'data'],
    ['used', 'a.pom', 'data'],
    ['used', 'removed.pom', 'data'],
    ['unit-close', 'maven-directory', 'repository/g/a/1'],
    ['dir-close', 'repository/g/a/1'],
    ['dir-close', 'repository/g/a'],
    ['dir-close', 'repository/g'],
    ['dir-close', 'repository'],
    ['dir-close', ''],
  ]);
  for (const p of [
    'repository/g/a/1/a.jar',
    'repository/g/a/1/a.pom',
    'repository/g/a/1/child/b.jar',
  ]) {
    await old(f, p);
  }
  const out = await captureObservations(f.store, { budget: f.budget }),
    units: Value[] = [];
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      if (tuple(v)[0] === 'unit-open') {
        units.push(v);
      }
    },
  );
  expect(units.map((v) => tuple(v).slice(1, 6))).toEqual([
    ['maven-directory', 'repository/g/a/1', 'direct', 'used', 'retain'],
    ['maven-directory', 'repository/g/a/1/child', 'direct', 'none', 'delete'],
  ]);
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
it.each([false, true])(
  'isolates Maven snapshot ownership to direct children; nested=%s',
  async (nested) => {
    const hard = ['.mammoth/**'],
      model = resolveModel(
        [
          'model',
          1,
          'maven',
          hard,
          [
            ['data', ['repository/**/*.jar'], hard, 'aggregate', null, 'default', 0],
            ['state', ['repository/**/*.pom'], hard, 'single-writer', 'A', 'default', 0],
          ],
        ],
        'observation-owner-',
        1,
      );
    const f = await fixture('maven', { model }),
      coordinate = 'repository/g/a/1';
    await old(f, coordinate + '/a.jar');
    await old(f, coordinate + (nested ? '/child/a.pom' : '/a.pom'));
    const capture = captureObservations(f.store, { budget: f.budget });
    if (nested) {
      await expect(capture).resolves.toHaveProperty('index');
    } else {
      await expect(capture).rejects.toThrow('Maven direct unit splits a snapshot owner');
    }
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
it.each([true, false])(
  'only deletes complete Gradle workspace markers; complete=%s',
  async (complete) => {
    const f = await fixture('gradle'),
      root = 'caches/transforms-4/' + 'a'.repeat(32);
    await old(f, root + '/metadata.bin');
    if (complete) {
      await old(f, root + '/results.bin');
      await old(f, root + '/transformed/a');
    }
    const out = await captureObservations(f.store, { budget: f.budget }),
      units: Value[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (v) => {
        if (tuple(v)[0] === 'unit-open') {
          units.push(v);
        }
      },
    );
    expect(units).toHaveLength(1);
    expect(deletion(units[0])).toBe(complete ? 'delete' : 'retain');
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
it.each([true, false])(
  'captures Kotlin DSL version-catalog accessor workspaces as complete units; complete=%s',
  async (complete) => {
    const f = await fixture('gradle'),
      root = 'caches/9.8.1/kotlin-dsl/accessors/' + 'c'.repeat(32) + '-VC';
    await old(f, root + '/metadata.bin');
    await old(f, root + '/classes/org/gradle/accessors/dm/LibrariesForLibs.class');
    if (complete) {
      await old(f, root + '/sources/org/gradle/accessors/dm/LibrariesForLibs.kt');
    }
    const warning = vi.fn();
    const out = await captureObservations(f.store, { budget: f.budget, onWarning: warning }),
      units: Value[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (v) => {
        if (tuple(v)[0] === 'unit-open') {
          units.push(v);
        }
      },
    );
    expect(units.map((u) => tuple(u).slice(1, 3))).toEqual([
      ['kotlin-version-catalog-accessors', root],
    ]);
    expect(deletion(units[0])).toBe(complete ? 'delete' : 'retain');
    expect(warning).not.toHaveBeenCalled();
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
// Documented opt-out for large builds: excluding all of `ic/` removes whole units, which
// capture accepts, unlike partial-workspace excludes.
it('skips Kotlin DSL incremental-compilation entries excluded as a whole', async () => {
  const f = await fixture('gradle', { excluded: ['caches/*/kotlin-dsl/ic/**'] }),
    ic = 'caches/9.9.3/kotlin-dsl/ic/' + 'e'.repeat(32),
    script = 'caches/9.9.3/kotlin-dsl/scripts/' + 'a'.repeat(32);
  await old(f, ic + '/outputs/Build_gradle.class');
  await old(f, ic + '/sources/build.gradle.kts');
  await old(f, script + '/metadata.bin');
  await old(f, script + '/classes/Build_gradle.class');
  await old(f, script + '/instrumented/classes/Build_gradle.class');
  const warning = vi.fn();
  const out = await captureObservations(f.store, { budget: f.budget, onWarning: warning }),
    roots: Value[] = [];
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      if (tuple(v)[0] === 'unit-open') {
        roots.push(tuple(v)[2]);
      }
    },
  );
  expect(roots).toEqual([script]);
  expect(warning).not.toHaveBeenCalled();
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
// Gradle 9.9 writes `ic-state/` only from a script's second compile on.
it.each([
  ['with ic-state', true, true],
  ['without ic-state', false, true],
  ['without sources', true, false],
] as const)(
  'captures Kotlin DSL incremental-compilation entries as complete units (%s)',
  async (_, state, complete) => {
    const f = await fixture('gradle'),
      root = 'caches/9.9.3/kotlin-dsl/ic/' + 'e'.repeat(32);
    await old(f, root + '/outputs/Build_gradle.class');
    if (complete) {
      await old(f, root + '/sources/build.gradle.kts');
    }
    if (state) {
      await old(f, root + '/ic-state/last-build.bin');
    }
    const warning = vi.fn();
    const out = await captureObservations(f.store, { budget: f.budget, onWarning: warning }),
      units: Value[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (v) => {
        if (tuple(v)[0] === 'unit-open') {
          units.push(v);
        }
      },
    );
    expect(units.map((u) => tuple(u).slice(1, 3))).toEqual([
      ['kotlin-incremental-compilation', root],
    ]);
    expect(deletion(units[0])).toBe(complete ? 'delete' : 'retain');
    expect(warning).not.toHaveBeenCalled();
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
const accessors = (version: string) => `caches/${version}/dependencies-accessors/${'d'.repeat(40)}`;
const zinc = 'caches/8.14.6/zinc-1.10.4_2.13.17_21';
// Gradle 8 keeps `gc.properties` at the store root, Gradle 9 moves bookkeeping into
// `.internal/`; Scala 3 builds open the Zinc cache without writing a bridge.
it.each([
  [
    'Gradle 8 version-catalog accessors',
    accessors('8.14.6'),
    'version-catalog-accessors',
    ['metadata.bin', 'classes/org/gradle/accessors/dm/LibrariesForLibs.class', 'sources/L.java'],
    ['caches/8.14.6/dependencies-accessors/gc.properties'],
    true,
  ],
  [
    'Gradle 9 version-catalog accessors',
    accessors('9.9.2'),
    'version-catalog-accessors',
    ['metadata.bin', 'classes/org/gradle/accessors/dm/LibrariesForLibs.class', 'sources/L.java'],
    [
      'caches/9.9.2/dependencies-accessors/.internal/gc.properties',
      'caches/9.9.2/dependencies-accessors/.internal/locks/' + 'd'.repeat(40) + '.lock',
    ],
    true,
  ],
  [
    'version-catalog accessors without sources',
    accessors('9.9.2'),
    'version-catalog-accessors',
    ['metadata.bin', 'classes/org/gradle/accessors/dm/LibrariesForLibs.class'],
    [],
    false,
  ],
  [
    'a Zinc compiler bridge',
    zinc,
    'zinc-compiler-bridge',
    ['compiler-bridge.jar'],
    [zinc + '/zinc-1.10.4_2.13.17_21.lock'],
    true,
  ],
] as const)(
  'captures %s as a complete unit',
  async (_, root, kind, members, bookkeeping, complete) => {
    // The preset's exclude; the fixture's single partition owns all of `caches/**`.
    const f = await fixture('gradle', {
      excluded: ['caches/*/dependencies-accessors/.internal/**'],
    });
    for (const member of members) {
      await old(f, root + '/' + member);
    }
    for (const path of bookkeeping) {
      await old(f, path);
    }
    const warning = vi.fn();
    const out = await captureObservations(f.store, { budget: f.budget, onWarning: warning }),
      units: Value[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (v) => {
        if (tuple(v)[0] === 'unit-open') {
          units.push(v);
        }
      },
    );
    expect(units.map((u) => tuple(u).slice(1, 3))).toEqual([[kind, root]]);
    expect(deletion(units[0])).toBe(complete ? 'delete' : 'retain');
    expect(warning).not.toHaveBeenCalled();
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
it('keeps a Zinc cache directory that holds only its lock as an incomplete unit', async () => {
  const f = await fixture('gradle');
  await old(f, zinc + '/zinc-1.10.4_2.13.17_21.lock');
  const warning = vi.fn();
  const out = await captureObservations(f.store, { budget: f.budget, onWarning: warning }),
    units: Value[] = [];
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      if (tuple(v)[0] === 'unit-open') {
        units.push(v);
      }
    },
  );
  expect(units.map((u) => tuple(u).slice(1, 3))).toEqual([['zinc-compiler-bridge', zinc]]);
  expect(deletion(units[0])).toBe('retain');
  expect(warning).not.toHaveBeenCalled();
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
it.each(['policy', 'phase', 'abort', 'mutation'] as const)(
  'rejects %s before granting observation authority',
  async (what) => {
    const f = await fixture();
    await old(f, 'data/a');
    const options: { budget: typeof f.budget; signal?: AbortSignal; maxDirectoryEntries?: number } =
      { budget: f.budget };
    if (what === 'policy') {
      options.maxDirectoryEntries = 200000;
    }
    if (what === 'abort') {
      const abort = new AbortController();
      abort.abort(new Error('abort'));
      options.signal = abort.signal;
    }
    if (what === 'phase') {
      const state = f.store.codec.schemas.documents['local-state'].parse(await f.store.state());
      state[3]++;
      state[4] = 'build-ready';
      await f.store.updateState(state);
    }
    if (what === 'mutation') {
      vi.spyOn(f.store, 'fail').mockImplementation(async (point) => {
        if (point === 'observations-candidate') {
          await writeFile(f.store.root.resolve('data/a'), 'changed');
        }
      });
    }
    if (what === 'mutation') {
      await captureObservations(f.store, options);
      // Observations are expected facts, not mutation authority. The consuming
      // original/native join rejects the late write before any GC deletion.
      await expect(executeGc(f.store, options)).rejects.toThrow();
    } else {
      await expect(captureObservations(f.store, options)).rejects.toThrow();
      expect(localStatus(await f.store.state())).toBe(
        what === 'phase' ? 'build-ready' : 'post-active',
      );
    }
    await f.finish();
    expect(f.budget.retained).toBe(0);
  },
);
it('does not follow an excluded symlink or accept a managed one', async () => {
  const f = await fixture();
  await old(f, 'data/a');
  await symlink(f.store.root.resolve('data/a'), f.store.root.resolve('data/kept.lock'));
  const out = await captureObservations(f.store, { budget: f.budget });
  expect(out.reference[3]).toBeGreaterThan(0);
  const other = await fixture();
  await old(other, 'data/a');
  await symlink(other.store.root.resolve('data/a'), other.store.root.resolve('data/link'));
  await expect(captureObservations(other.store, { budget: other.budget })).rejects.toThrow(
    'Unsupported',
  );
  await other.finish();
  expect(other.budget.retained).toBe(0);
});
it('captures growing shared Maven coordinates with linear work and stable policy cutoff', async () => {
  const counts: number[] = [];
  for (const count of [4, 16]) {
    const f = await fixture();
    for (let n = 0; n < count; n++) {
      const unit = `repository/shared/unit-${n}`;
      await old(f, unit + '/a.jar');
      await old(f, unit + '/a.pom');
    }
    await old(f, 'repository/shared/keep.lock');
    const before = f.store.codec.schemas.documents.bindings.parse(
      await f.store.readDocument(bindingsRef(await f.store.state()), 'bindings'),
    )[8];
    const pointReads = vi.spyOn(InstallScratch.prototype, 'record');
    const out = await captureObservations(f.store, { budget: f.budget });
    // One root/repository/shared read each and one render + digest visit per unit node.
    expect(pointReads).toHaveBeenCalledTimes(3 + 6 * count);
    pointReads.mockRestore();
    let records = 0;
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async () => {
        records++;
      },
    );
    counts.push(records);
    expect(out.work.listings).toBe(3 + count);
    expect(out.work.entries).toBe(3 + 3 * count);
    await f.finish();
    expect(f.budget.retained).toBe(0);
    const after = f.store.codec.schemas.documents.bindings.parse(
      await f.store.readDocument(bindingsRef(await f.store.state()), 'bindings'),
    )[8];
    expect(after).toEqual(before);
  }
  expect(counts[1] - counts[0]).toBe(72); // six rows per unit, no child projections
});

it('ignores prepare-time activity for removed files and replaced file/directory kinds', async () => {
  const imported: Value[] = [
    ['dir-open', ''],
    ['dir-open', 'data'],
    ['used', 'a', 'data'],
    ['used', 'missing', 'data'],
    ['dir-close', 'data'],
    ['dir-close', ''],
  ];
  const f = await fixture('maven', {}, imported);
  await old(f, 'data/a/new');
  await old(f, 'data/b');
  const out = await captureObservations(f.store, { budget: f.budget }),
    files: Value[] = [];
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      if (tuple(v)[0] === 'file') {
        files.push(v);
      }
    },
  );
  expect(files).toHaveLength(2);
  expect(files.every((v) => activity(v) === 'none')).toBe(true);
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
it('retains whole imported activity on the surviving post-build workspace view', async () => {
  const root = 'caches/transforms-4/' + 'a'.repeat(32),
    imported: Value[] = [
      ['dir-open', ''],
      ['dir-open', 'caches'],
      ['dir-open', 'caches/transforms-4'],
      ['dir-open', root],
      ['unit-open', 'artifact-transform', root, 'subtree', 'upsert'],
      ['upsert', 'removed', 'data'],
      ['unit-close', 'artifact-transform', root],
      ['dir-close', root],
      ['dir-close', 'caches/transforms-4'],
      ['dir-close', 'caches'],
      ['dir-close', ''],
    ],
    f = await fixture('gradle', {}, imported);
  for (const name of ['metadata.bin', 'results.bin', 'transformed/current']) {
    await old(f, root + '/' + name);
  }
  const out = await captureObservations(f.store, { budget: f.budget }),
    files: Value[] = [];
  await f.store.readStream(
    out.reference,
    'observations',
    { budget: f.budget, partition: null },
    async (v) => {
      if (tuple(v)[0] === 'file') {
        files.push(v);
      }
    },
  );
  expect(files).toHaveLength(3);
  expect(files.every((v) => activity(v) === 'upsert' && deletion(v) === 'retain')).toBe(true);
  await f.finish();
  expect(f.budget.retained).toBe(0);
});
it('rejects cancellation during final cleanup after durable observation commitment', async () => {
  const f = await fixture();
  await old(f, 'data/a');
  const abort = new AbortController(),
    reason = new Error('cancel at final cleanup'),
    walk = nativeWalk.walkNative;
  // The walk is closed in capture's final cleanup; the retained index owns the spool scratch.
  vi.spyOn(nativeWalk, 'walkNative').mockImplementation((...args) => {
    const iterator = walk(...args),
      close = iterator.return.bind(iterator);
    iterator.return = async (value) => {
      const result = await close(value);
      abort.abort(reason);
      return result;
    };
    return iterator;
  });
  await expect(
    captureObservations(f.store, { budget: f.budget, signal: abort.signal }),
  ).rejects.toBe(reason);
  expect(localStatus(await f.store.state())).toBe('post-active');
  await f.finish();
  expect(f.budget.retained).toBe(0);
});

it.each([
  ['standalone', 'remote', 'upsert'],
  ['distributed-aggregator', null, 'upsert'],
  ['distributed-aggregator', 'local', 'upsert'],
  ['distributed-aggregator', 'remote', 'none'],
  ['distributed-worker', null, 'none'],
  ['distributed-worker', 'local', 'upsert'],
] as const)(
  'classifies snapshot activity for %s writer=%s as %s',
  async (role, writer, expected) => {
    const hard = ['.mammoth/**'];
    const model = resolveModel(
      [
        'model',
        1,
        'maven',
        hard,
        [['state', ['state/**'], hard, 'single-writer', writer, 'default', 0]],
      ],
      'snapshot-activity-',
      1,
    );
    const f = await fixture('maven', { model, role, job: 'local' });
    await old(f, 'state/a');
    const out = await captureObservations(f.store, { budget: f.budget });
    const files: Value[] = [];
    await f.store.readStream(
      out.reference,
      'observations',
      { budget: f.budget, partition: null },
      async (row) => {
        if (tuple(row)[0] === 'file') {
          files.push(row);
        }
      },
    );
    expect(files).toHaveLength(1);
    expect(activity(files[0])).toBe(expected);
    expect(deletion(files[0])).toBe('retain');
    await f.finish();
  },
);
it('shares retained file rows and file edges with the index across units in a shared parent', async () => {
  const counts: number[] = [];
  for (const width of [8, 32]) {
    const f = await fixture(),
      files: Record<string, string> = {};
    for (let unit = 0; unit < width; unit++) {
      for (let n = 0; n < 3; n++) {
        files[`data/shared/u${String(unit).padStart(3, '0')}/${n}`] = 'x';
      }
    }
    await f.files('', files);
    const before = f.store.root.work.metadataRowsWritten,
      out = await captureObservations(f.store, { budget: f.budget });
    counts.push(f.store.root.work.metadataRowsWritten - before);
    const index = out.index!,
      file = await index.file('data/shared/u001/2');
    try {
      expect(file.node.slice(0, 6)).toEqual([
        'observed-file',
        'data/shared/u001/2',
        expect.any(Array),
        'data',
        'none',
        'retain',
      ]);
    } finally {
      file.release();
    }
    let nodes = 0;
    for await (const node of index.walk()) {
      expect(node[0]).toMatch(/^observed-(file|directory)$/);
      nodes++;
    }
    expect(nodes).toBe(3 + width * 4); // root, data, shared, and per unit one directory, three files
    await f.finish();
    expect(f.budget.retained).toBe(0);
  }
  // Per unit (one directory, three files): eight spool rows, five stream rows (no child
  // projections), and only the directory row and its parent edge in the index.
  expect(counts[1] - counts[0]).toBe(24 * 15);
});
