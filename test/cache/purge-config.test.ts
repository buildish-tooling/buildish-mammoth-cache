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

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseCachePartitionsInput } from '../../src/config/shared';
import { createCachePartitions } from '../../src/cache/model';
import { resolveCacheModel, resolveModel } from '../../src/cache/streaming/codec/model';
import { LocalCodec } from '../../src/cache/streaming/store/local-schema';
import { writeLocalStream, readLocalStream } from '../../src/cache/streaming/store/local-stream';
import { rawSha, type Value } from '../../src/cache/streaming/codec/encoding';
import { localOptions } from './streaming/local-fixtures';
import { WorkingBudget } from '../../src/cache/streaming/codec/working-budget';

const preset = {
  id: 'data',
  displayName: 'Data',
  description: '',
  defaultEnabled: true,
  relativeIncludeGlobs: ['data/**'],
  relativeExcludeGlobs: ['data/ordinary'],
  purgeableGlobs: ['data/*.tmp'],
};
it('resolves inherited, disabled, replacement and custom purge configuration in existing input', () => {
  for (const [input, expected] of [
    [{ id: 'data' }, ['data/*.tmp']],
    [{ id: 'data', purgeableGlobs: [] }, []],
    [{ id: 'data', purgeableGlobs: ['data/*.bak'] }, ['data/*.bak']],
  ] as const) {
    const [part] = createCachePartitions(parseCachePartitionsInput(JSON.stringify([input])), [
      preset,
    ]);
    expect(part.purgeableGlobs ?? []).toEqual(expected);
    expect(part.relativeExcludeGlobs).toEqual(['data/ordinary']);
  }
  expect(createCachePartitions([{ id: 'data', includes: [] }], [preset])).toEqual([]);
  const [custom] = createCachePartitions(
    parseCachePartitionsInput(
      '[{"id":"custom","includes":["custom/**"],"purgeableGlobs":["custom/*.tmp"]}]',
    ),
  );
  expect(custom.purgeableGlobs).toEqual(['custom/*.tmp']);
  expect(custom.relativeExcludeGlobs).toEqual([]);
  expect(
    createCachePartitions([{ id: 'custom', includes: ['custom/**'] }])[0].purgeableGlobs,
  ).toBeUndefined();
});
it.each(['../x', '/outside', '~/.x', '!data/x', 'data/{a,b}'])(
  'rejects unsafe purge glob %s with existing input validation',
  (rule) => {
    expect(() =>
      parseCachePartitionsInput(JSON.stringify([{ id: 'data', purgeableGlobs: [rule] }])),
    ).toThrow();
  },
);
function model(purge: string[] = []) {
  return resolveModel(
    [
      'model',
      1,
      'maven',
      ['.mammoth/**', '**/*.lock'],
      [
        [
          'data',
          ['data/**'],
          ['.mammoth/**', '**/*.lock'],
          'aggregate',
          null,
          'default',
          0,
          ...(purge.length ? [purge] : []),
        ],
        ['other', ['other/**'], ['.mammoth/**', '**/*.lock'], 'aggregate', null, 'default', 0],
      ],
    ],
    'purge-',
    1,
  );
}
it('binds deletion permission separately even when effective upload exclusions are identical', () => {
  const off = model(),
    on = model(['data/runtime.lock']);
  expect(() => off.owner('data/runtime.lock')).toThrow();
  expect(() => on.owner('data/runtime.lock')).toThrow();
  expect(off.purge('data/runtime.lock')).toEqual([]);
  expect(on.purge('data/runtime.lock')).toEqual(['data']);
  expect(on.id).not.toBe(off.id);
  const options = localOptions();
  const a = new LocalCodec({ ...options, model: off }),
    b = new LocalCodec({ ...options, model: on });
  expect(a.options.model.id).not.toBe(b.options.model.id);
});
it('rejects conflicting original ownership rather than hiding it behind a derived exclusion', () => {
  const m = model(['other/*.tmp']);
  expect(() => m.purge('other/a.tmp')).toThrow('original partition ownership');
  expect(() => m.owner('other/a.tmp')).not.toThrow();
  expect(m.purge('data/keep')).toEqual([]);
});
it('deduplicates matching claims, excludes purgeable payloads and refuses opaque/reserved rules', () => {
  const m = resolveModel(
    [
      'model',
      1,
      'maven',
      ['.mammoth/**'],
      [
        [
          'data',
          ['data/**'],
          ['.mammoth/**'],
          'aggregate',
          null,
          'default',
          0,
          ['data/*.tmp', 'shared/*.tmp'],
        ],
        ['other', ['other/**'], ['.mammoth/**'], 'aggregate', null, 'default', 0, ['shared/*.tmp']],
      ],
    ],
    'purge-',
    1,
  );
  expect(m.purge('shared/a.tmp')).toEqual(['data', 'other']);
  expect(() => m.owner('data/a.tmp')).toThrow();
  for (const rule of ['.mammoth/secret', 'caches/journal-1/file']) {
    expect(() =>
      resolveModel(
        [
          'model',
          1,
          'gradle',
          ['.mammoth/**', 'caches/journal-1/**'],
          [
            [
              'data',
              ['**'],
              ['.mammoth/**', 'caches/journal-1/**'],
              'aggregate',
              null,
              'default',
              0,
              [rule],
            ],
          ],
        ],
        'purge-',
        1,
      ),
    ).toThrow('opaque');
  }
});

it('round trips resolved rules in exact model reference streams', async () => {
  const definition = {
    buildToolId: 'maven' as const,
    partitions: createCachePartitions([], [preset], ['.mammoth/**']),
    hardCacheExcludeGlobs: ['.mammoth/**'],
  };
  const resolved = resolveCacheModel(definition, 'purge-', 1),
    codec = new LocalCodec({ ...localOptions(), model: resolved }),
    budget = new WorkingBudget();
  const records: Value[] = [
    ['model-header', resolved.tuple[2], resolved.tuple[3]],
    ...resolved.partitions.map((p) => ['partition', ...p]),
  ];
  const chunks = [];
  for await (const bytes of writeLocalStream(
    (async function* () {
      yield* records;
    })(),
    'model',
    { codec, budget, partition: null },
    () => {},
  )) {
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks),
    ref = ['ref', 'model', codec.schemas.prefix + 'model.ndjson', bytes.length, rawSha(bytes)];
  await readLocalStream(
    (async function* () {
      yield bytes;
    })(),
    'model',
    { codec, budget, partition: null },
    ref,
  );
  const changed = resolveCacheModel(
    {
      ...definition,
      partitions: createCachePartitions(
        [{ id: 'data', purgeableGlobs: [] }],
        [preset],
        ['.mammoth/**'],
      ),
    },
    'purge-',
    1,
  );
  await expect(
    readLocalStream(
      (async function* () {
        yield bytes;
      })(),
      'model',
      { codec: new LocalCodec({ ...localOptions(), model: changed }), budget, partition: null },
      ref,
    ),
  ).rejects.toThrow();
  expect(budget.retained).toBe(0);
});

it('matches the independently calculated P0 frozen purge model vector', () => {
  const value = [
    'model',
    1,
    'maven',
    ['.mammoth/**'],
    [['data', ['data/**'], ['.mammoth/**'], 'aggregate', null, 'default', 0, ['data/*.tmp']]],
  ];
  expect(resolveModel(value, 'purge-', 1).id).toBe(
    '1af7f00459531ee214786c73d330bf6155a771fa44297d239853b8e46259b85f',
  );
  expect(readFileSync('docs/dev/cache-protocol-vectors.md', 'utf8')).toContain(
    '1af7f00459531ee214786c73d330bf6155a771fa44297d239853b8e46259b85f',
  );
});
