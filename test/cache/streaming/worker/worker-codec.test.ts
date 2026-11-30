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

// Split candidate: when you next change this file, split it by concern, with shared setup in a
// fixture module (see provider-composition-fixtures.ts in the parent directory):
// - literal vectors, seals and gzip framing;
// - workspace membership and partition ownership;
// - evidence lifetime: abort, disposal and cleanup.
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import * as encoding from '../../../../src/cache/streaming/codec/encoding';
import { describe, expect, it, vi } from 'vitest';
import {
  readWorkerArchive,
  writeWorkerArchive,
  type WorkerEvent,
  type WorkerWriter,
} from '../../../../src/cache/streaming/worker/worker-codec';
import {
  globalChannelKey,
  type WorkerContext,
  type WorkerSweepEvidence,
} from '../../../../src/cache/streaming/worker/worker-state';
import { resolveModel } from '../../../../src/cache/streaming/codec/model';
import { TreeState } from '../../../../src/cache/streaming/store/tree-state';
import { Digest, type Value } from '../../../../src/cache/streaming/codec/encoding';
import {
  byteSource,
  context,
  eventsFromTrace,
  FixtureMembership,
  modelVector,
  traceArchive,
  workerTrace,
} from '../protocol-fixtures';
import { WorkingBudget } from '../../../../src/cache/streaming/codec/working-budget';
import { ends, tarMember } from '../tar-fixtures';

function expected(): WorkerContext {
  return {
    model: resolveModel(modelVector, 'vectors-', 1),
    context: [...context],
    authorizedSnapshots: ['metadata'],
    budget: new WorkingBudget(),
    membership: new FixtureMembership(),
  };
}
async function read(bytes: Buffer, options = expected()) {
  const seen: Value[] = [];
  let fileBytes = 0;
  const result = await readWorkerArchive(byteSource(bytes), {
    ...options,
    async consumeFile({ body }) {
      for await (const b of body) {
        fileBytes += b.length;
      }
    },
    async event(v) {
      seen.push(v);
    },
  });
  return { result, seen, fileBytes };
}
async function write(options: WorkerWriter, events: AsyncIterable<WorkerEvent>) {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    highWaterMark: 16384,
    write(b, _encoding, callback) {
      chunks.push(Buffer.from(b));
      callback();
    },
  });
  const result = await writeWorkerArchive(sink, options, () => events);
  return { bytes: Buffer.concat(chunks), result };
}
const guard = async () => {};
it('reads completed sweep evidence with the current worker context', async () => {
  const options = expected();
  const sweep: WorkerSweepEvidence = ['sweep-usage', 'generation-key', 12, 34, ['data']];
  const output = await write(
    { ...options, snapshots: [], sweep, assertStable: guard },
    eventsFromTrace(workerTrace('W0')),
  );
  const { result } = await read(output.bytes);
  expect(result.identity[1]).toBe(3);
  expect(result.identity[4]).toEqual(context);
  expect(result.identity[8]).toEqual(sweep);
});

it.each(
  (
    [
      ['sweep-usage', 'generation-key', 34, 12, ['data']],
      ['sweep-usage', 'generation-key', 12, 34, ['data', 'data']],
      ['sweep-usage', 'generation-key', 12, 34, ['metadata']],
    ] satisfies WorkerSweepEvidence[]
  ).map((sweep) => [sweep] as const),
)('rejects malformed sweep evidence %j', async (sweep) => {
  await expect(
    write(
      { ...expected(), snapshots: [], sweep, assertStable: guard },
      eventsFromTrace(workerTrace('W0')),
    ),
  ).rejects.toThrow();
});

describe('independent literal worker vectors', () => {
  for (const [name, sha] of [
    ['W0', '3ae86d97a1b114c419701af7e33b1493a9e8a968c0a0c3e3602418ce302d4a2d'],
    ['W1', 'e6784dbf12654174b41a4723409e01a5fa196107b3319b3103d2d7a7ebc23b6f'],
  ] as const) {
    it(
      'reads ' + name + ' literal headers/controls and independently derives all seals',
      async () => {
        const options = expected(),
          actual = await read(traceArchive(workerTrace(name)), options);
        expect(actual.result.eventSha).toBe(sha);
        expect(actual.fileBytes).toBe(name === 'W1' ? 3 : 0);
        expect(actual.result.counts).toEqual(name === 'W1' ? [2, 5, 1, 0, 3] : [0, 2, 0, 0, 0]);
        expect(options.budget.retained).toBe(0);
        expect((options.membership as FixtureMembership).disposed).toBe(true);
      },
    );
    it('writes ' + name + ' with exact independently specified control tuples', async () => {
      const trace = workerTrace(name),
        options = expected();
      const output = await write(
        { ...options, snapshots: name === 'W1' ? ['metadata'] : [], assertStable: guard },
        eventsFromTrace(trace),
      );
      const actual = await read(output.bytes);
      const controls = trace
        .filter((w) => w[0] !== 'file')
        .map((w) => (w[0] === 'control' ? w[2] : w[1]));
      expect(actual.seen).toEqual(controls);
      expect(actual.result.eventSha).toBe(sha);
      expect(output.result.eventSha).toBe(sha);
    });
  }
});
it.each([
  'missing-pair',
  'wrong-ordinal',
  'wrong-content',
  'old-arity',
  'old-profile',
  'v2-profile',
  'body-tamper',
  'unit-count',
  'final-seal',
  'wrong-context',
  'wrong-channel',
  'extra-control',
])('rejects %s without releasing a valid contribution', async (mutation) => {
  const trace = workerTrace('W1');
  if (mutation === 'missing-pair') {
    trace.splice(
      trace.findIndex((w) => w[0] === 'control' && w[1] === 6),
      1,
    );
  }
  if (mutation === 'wrong-ordinal') {
    (trace.find((w) => w[0] === 'control' && w[1] === 6)![2] as Value[])[2] = 2;
  }
  if (mutation === 'wrong-content') {
    (trace.find((w) => w[0] === 'control' && w[1] === 6)![2] as Value[])[3] = '0'.repeat(64);
  }
  if (mutation === 'old-arity') {
    (trace.find((w) => w[0] === 'control' && w[1] === 6)![2] as Value[]).splice(
      3,
      0,
      '0'.repeat(64),
    );
  }
  if (mutation === 'old-profile') {
    (trace[0][1] as Value[])[2] = 'worker-tar-v1';
  }
  if (mutation === 'v2-profile') {
    (trace[0][1] as Value[])[2] = 'worker-tar-v2';
  }
  if (mutation === 'body-tamper') {
    trace.find((w) => w[0] === 'file' && w[1] === 2)![3] = '616264';
  }
  if (mutation === 'unit-count') {
    ((trace.find((w) => w[0] === 'control' && w[1] === 8)![2] as Value[])[4] as Value[])[0] = 3;
  }
  if (mutation === 'final-seal') {
    (trace[trace.length - 1][1] as Value[])[6] = '0'.repeat(64);
  }
  if (mutation === 'wrong-context') {
    ((trace[0][1] as Value[])[4] as Value[])[4] = 'B';
  }
  if (mutation === 'wrong-channel') {
    (trace[1][2] as Value[])[1] = 1;
  }
  if (mutation === 'extra-control') {
    trace.push(['control', 21, ['dir-open', 2, '']]);
  }
  const options = expected();
  await expect(read(traceArchive(trace), options)).rejects.toThrow();
  expect(options.budget.retained).toBe(0);
  expect((options.membership as FixtureMembership).disposed).toBe(true);
});
it('does not accept a valid application seal before a late gzip failure', async () => {
  const bytes = traceArchive(workerTrace('W1'));
  bytes[bytes.length - 8] ^= 1;
  let complete = false;
  await expect(
    readWorkerArchive(byteSource(bytes), {
      ...expected(),
      async consumeFile({ body }) {
        for await (const b of body) {
          void b;
        }
      },
      async event(value) {
        if ((value as Value[])[0] === 'complete') {
          complete = true;
        }
      },
    }),
  ).rejects.toThrow('CRC');
  expect(complete).toBe(true);
});
// Protocol: docs/dev/cache-protocol-vectors.md#invalid-framing-and-binding-vectors
describe('control batches', () => {
  const record = (value: Value) => Buffer.from(JSON.stringify(value) + '\n');
  const control = (name: string, body: Buffer) => tarMember(name, body, { mode: 384 });
  // W0 has no payload files: identity.json, 1.ndjson with controls 1-8 and complete.json.
  function w0(members: (identity: Buffer, controls: Buffer[], complete: Buffer) => Buffer[]) {
    const trace = workerTrace('W0');
    return gzipSync(
      Buffer.concat([
        ...members(
          record(trace[0][1]),
          trace.slice(1, -1).map((w) => record(w[2])),
          record(trace.at(-1)![1]),
        ),
        ends,
      ]),
    );
  }
  it('reads any grouping of the same records to the same seals', async () => {
    for (const name of ['W0', 'W1'] as const) {
      const grouped = await read(traceArchive(workerTrace(name))),
        single = await read(traceArchive(workerTrace(name), 'single'));
      expect(single.result.eventSha).toBe(grouped.result.eventSha);
      expect(single.seen).toEqual(grouped.seen);
    }
    const valid = await read(
      w0((identity, controls, complete) => [
        control('.mammoth-meta/identity.json', identity),
        control('.mammoth-meta/1.ndjson', Buffer.concat(controls)),
        control('.mammoth-meta/complete.json', complete),
      ]),
    );
    expect(valid.result.counts).toEqual([0, 2, 0, 0, 0]);
  });
  it.each([
    [
      'a batch not named by its first sequence',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', i),
        control('.mammoth-meta/2.ndjson', Buffer.concat(c)),
        control('.mammoth-meta/complete.json', e),
      ],
      'sequence/name',
    ],
    [
      'one record per v2 control member',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', i),
        ...c.map((body, n) => control(`.mammoth-meta/${n + 1}.json`, body)),
        control('.mammoth-meta/complete.json', e),
      ],
      'sequence/name',
    ],
    [
      'the complete record inside the last batch',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', i),
        control('.mammoth-meta/1.ndjson', Buffer.concat([...c, e])),
      ],
      'sequence/name',
    ],
    [
      'a second record in identity.json',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', Buffer.concat([i, c[0]])),
        control('.mammoth-meta/2.ndjson', Buffer.concat(c.slice(1))),
        control('.mammoth-meta/complete.json', e),
      ],
      'sequence/name',
    ],
    [
      'an empty batch',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', i),
        control('.mammoth-meta/1.ndjson', Buffer.concat(c)),
        control('.mammoth-meta/9.ndjson', Buffer.alloc(0)),
        control('.mammoth-meta/complete.json', e),
      ],
      'Empty control member',
    ],
    [
      'a last record without its final LF',
      (i: Buffer, c: Buffer[], e: Buffer) => [
        control('.mammoth-meta/identity.json', i),
        control('.mammoth-meta/1.ndjson', Buffer.concat(c).subarray(0, -1)),
        control('.mammoth-meta/complete.json', e),
      ],
      'record framing',
    ],
  ])('rejects %s', async (_name, members, message) => {
    const options = expected();
    await expect(read(w0(members), options)).rejects.toThrow(message);
    expect(options.budget.retained).toBe(0);
    expect((options.membership as FixtureMembership).disposed).toBe(true);
  });
  // Controls between two payload files share one bounded member, however many directories
  // and usage rows a channel has.
  async function members(files: number, used: number) {
    async function* events(): AsyncGenerator<WorkerEvent> {
      yield { type: 'channel-open' };
      yield { type: 'dir-open', path: '' };
      for (let n = 0; n < files; n++) {
        const dir = 'shared/d' + String(n).padStart(4, '0');
        for (const path of ['shared', dir].slice(n ? 1 : 0)) {
          yield { type: 'dir-open', path };
        }
        yield {
          type: 'file',
          path: dir + '/f',
          size: 1,
          mode: 420,
          mtimeMs: 0,
          bytes: (async function* () {
            yield Buffer.from('x');
          })(),
          assertStable: guard,
        };
        yield { type: 'dir-close', path: dir };
      }
      if (files) {
        yield { type: 'dir-close', path: 'shared' };
      }
      yield { type: 'dir-close', path: '' };
      yield { type: 'channel-close' };
      yield { type: 'channel-open' };
      yield { type: 'dir-open', path: '' };
      for (let n = 0; n < used; n++) {
        yield { type: 'used', name: 'u' + String(n).padStart(4, '0') + 'x'.repeat(200) };
      }
      yield { type: 'dir-close', path: '' };
      yield { type: 'channel-close' };
    }
    const options = simple(),
      work = { tarBytes: 0, controlMembers: 0, controlBodyBytes: 0 },
      out = await write({ ...options, snapshots: [], assertStable: guard, work }, events());
    const names: string[] = [];
    const raw = gunzipSync(out.bytes);
    for (let at = 0; at + 512 <= raw.length && raw[at];) {
      const size = parseInt(raw.toString('ascii', at + 124, at + 136), 8) || 0;
      names.push(raw.toString('utf8', at, at + 100).split('\0')[0]);
      expect(size).toBeLessThanOrEqual(65536);
      at += 512 + Math.ceil(size / 512) * 512;
    }
    const decoded = await read(out.bytes, simple());
    expect(decoded.result.counts[0]).toBe(files);
    expect(options.budget.retained).toBe(0);
    return { names, work };
  }
  it('writes one batch per payload gap and splits a batch only at its byte bound', async () => {
    const small = await members(10, 0),
      large = await members(40, 0);
    // identity, complete, each file and the batch before it, and the trailing batch.
    expect(small.names).toHaveLength(2 + 2 * 10 + 1);
    expect(large.names.length - small.names.length).toBe(2 * 30);
    expect(large.names.filter((n) => n.endsWith('/')).length).toBe(0);
    // About 70,000 bytes of usage rows need two batches, not one member per row.
    const usage = await members(0, 330);
    expect(usage.work.controlBodyBytes).toBeGreaterThan(65536);
    expect(usage.names.filter((n) => n.endsWith('.ndjson'))).toHaveLength(2);
  });
});
it('detects changed/truncated caller-owned upsert membership evidence', async () => {
  const spool = new FixtureMembership();
  spool.seal = async () => () => (async function* () {})();
  await expect(
    read(traceArchive(workerTrace('W1')), { ...expected(), membership: spool }),
  ).rejects.toThrow('Changed upsert');
  expect(spool.disposed).toBe(true);
});
function simple() {
  const model = resolveModel(
    [
      'model',
      1,
      'gradle',
      ['.mammoth/**'],
      [['data', ['**'], ['.mammoth/**'], 'aggregate', null, 'default', 0]],
    ],
    'simple-',
    1,
  );
  return {
    model,
    context: [...context.slice(0, 7), 'gradle'] as WorkerContext['context'],
    authorizedSnapshots: [],
    budget: new WorkingBudget(),
    membership: new FixtureMembership(),
  };
}
async function* simpleEvents(time = 0, used = 'b'): AsyncGenerator<WorkerEvent> {
  yield { type: 'channel-open' };
  yield { type: 'dir-open', path: '' };
  yield {
    type: 'file',
    path: 'a',
    size: 3,
    mode: 420,
    mtimeMs: time,
    bytes: (async function* () {
      yield Buffer.from('abc');
    })(),
    assertStable: guard,
  };
  yield { type: 'dir-close', path: '' };
  yield { type: 'channel-close' };
  yield { type: 'channel-open' };
  yield { type: 'dir-open', path: '' };
  yield { type: 'used', name: used };
  yield { type: 'dir-close', path: '' };
  yield { type: 'channel-close' };
}
it.each([
  [2147483647000, null],
  [2147483648000, '2147483648'],
  [1700000000123, '1700000000.123'],
  [8589934592000, '8589934592'],
  [Number.MAX_SAFE_INTEGER, '9007199254740.991'],
] as const)(
  'preserves the wire representation and exact milliseconds for timestamp %i',
  async (time, paxTime) => {
    const out = await write(
      { ...simple(), snapshots: [], assertStable: guard },
      simpleEvents(time),
    );
    const raw = gunzipSync(out.bytes);
    expect(raw.includes(' mtime=')).toBe(paxTime !== null);
    if (paxTime !== null) {
      expect(raw.includes(` mtime=${paxTime}\n`)).toBe(true);
    }
    let actual = -1;
    const opts = simple();
    await readWorkerArchive(byteSource(out.bytes), {
      ...opts,
      async consumeFile({ header, body }) {
        actual = header.mtimeMs;
        for await (const b of body) {
          void b;
        }
      },
    });
    expect(actual).toBe(time);
    expect(opts.budget.retained).toBe(0);
  },
);
it('rejects upsert/usage overlap in the actual codec and disposes evidence', async () => {
  const options = { ...simple(), snapshots: [], assertStable: guard };
  await expect(write(options, simpleEvents(0, 'a'))).rejects.toThrow('Overlapping upsert');
  expect((options.membership as FixtureMembership).disposed).toBe(true);
  expect(options.budget.retained).toBe(0);
});
it('calls guarded sources around bytes and rejects instability before completion', async () => {
  let calls = 0;
  const options = {
    ...simple(),
    snapshots: [],
    async assertStable() {
      if (++calls === 2) {
        throw new Error('tree changed');
      }
    },
  };
  await expect(write(options, simpleEvents())).rejects.toThrow('tree changed');
  expect(calls).toBe(2);
  expect(options.budget.retained).toBe(0);
});
it('propagates failed output and cleans up current input/spool', async () => {
  const options = { ...simple(), snapshots: [], assertStable: guard };
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error('sink failed'));
    },
  });
  await expect(writeWorkerArchive(sink, options, () => simpleEvents())).rejects.toThrow(
    'sink failed',
  );
  expect((options.membership as FixtureMembership).disposed).toBe(true);
  expect(options.budget.retained).toBe(0);
});
it('aligns input-local snapshot IDs through model order', () => {
  const m = resolveModel(
    [
      'model',
      1,
      'maven',
      ['.mammoth/**'],
      [
        ...modelVector[4],
        ['other', ['other/**'], ['.mammoth/**'], 'single-writer', 'A', 'default', 0],
      ],
    ],
    'vectors-',
    1,
  );
  expect(globalChannelKey(m, ['metadata'], 2)).toBe(3);
  expect(globalChannelKey(m, ['other'], 2)).toBe(4);
});
it('bounds hierarchical name state and rejects files-first collisions', () => {
  const budget = new WorkingBudget(),
    tree = new TreeState(budget, 3);
  tree.open('');
  tree.file('a');
  tree.file('z');
  expect(() => tree.open('a')).toThrow('colliding');
  tree.file('zz');
  expect(() => tree.file('zzz')).toThrow('breadth');
  tree.dispose();
  expect(budget.retained).toBe(0);
  const small = new WorkingBudget(150);
  const limited = new TreeState(small);
  limited.open('');
  expect(() => limited.file('a')).toThrow('budget');
  limited.dispose();
  expect(small.retained).toBe(0);
});

const workspace = 'caches/8.10/transforms/' + 'a'.repeat(32);
async function* workspaceChannel(usage = false, missing = false): AsyncGenerator<WorkerEvent> {
  yield { type: 'channel-open' };
  const paths = ['', 'caches', 'caches/8.10', 'caches/8.10/transforms', workspace];
  for (const path of paths) {
    yield { type: 'dir-open', path };
  }
  yield {
    type: usage ? 'used-unit-open' : 'unit-open',
    unit: ['artifact-transform', workspace, 'subtree'],
  };
  for (const name of missing ? ['metadata.bin'] : ['metadata.bin', 'results.bin']) {
    if (usage) {
      yield { type: 'used', name };
    } else {
      yield {
        type: 'file',
        path: workspace + '/' + name,
        size: 1,
        mode: 420,
        mtimeMs: 0,
        bytes: (async function* () {
          yield Buffer.from('x');
        })(),
        assertStable: guard,
      };
    }
  }
  yield { type: 'dir-open', path: workspace + '/transformed' };
  yield { type: 'dir-close', path: workspace + '/transformed' };
  yield { type: usage ? 'used-unit-close' : 'unit-close' };
  for (const path of [...paths].reverse()) {
    yield { type: 'dir-close', path };
  }
  yield { type: 'channel-close' };
}
async function* emptyChannel(): AsyncGenerator<WorkerEvent> {
  yield { type: 'channel-open' };
  yield { type: 'dir-open', path: '' };
  yield { type: 'dir-close', path: '' };
  yield { type: 'channel-close' };
}
it('checks interleaved workspace facts, meaningful directories and constant markers', async () => {
  const options = { ...simple(), snapshots: [], assertStable: guard };
  const out = await write(
    options,
    (async function* () {
      yield* workspaceChannel();
      yield* emptyChannel();
    })(),
  );
  const opts = simple(),
    seen: Value[] = [];
  await readWorkerArchive(byteSource(out.bytes), {
    ...opts,
    async consumeFile({ body }) {
      for await (const b of body) {
        void b;
      }
    },
    async event(v) {
      seen.push(v);
    },
  });
  const close = seen.find((v) => (v as Value[])[0] === 'unit-close') as Value[];
  const sha = '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881';
  const semantic = new Digest('unit-semantic').update([
    'unit',
    'artifact-transform',
    workspace,
    'subtree',
  ]);
  const comparison = new Digest('unit-compare').update(['unit', 'artifact-transform']);
  semantic.update(['directory', workspace, 'open']);
  comparison.update(['directory', '', 'open']);
  for (const name of ['metadata.bin', 'results.bin']) {
    semantic.update(['file', workspace + '/' + name, 'data', 1, 420, 0, sha]);
    comparison.update(['file', name, 1, 420, sha]);
  }
  for (const phase of ['open', 'close']) {
    semantic.update(['directory', workspace + '/transformed', phase]);
    comparison.update(['directory', 'transformed', phase]);
  }
  semantic
    .update(['directory', workspace, 'close'])
    .update(['unit-end', 'artifact-transform', workspace]);
  comparison.update(['directory', '', 'close']);
  expect(close.slice(4)).toEqual([[2, 2, 1, 0, 2], semantic.digest(), comparison.digest()]);
  expect(opts.budget.retained).toBe(0);
});
it('verifies complete usage-only workspace membership without content facts', async () => {
  const out = await write(
    { ...simple(), snapshots: [], assertStable: guard },
    (async function* () {
      yield* emptyChannel();
      yield* workspaceChannel(true);
    })(),
  );
  const result = await readWorkerArchive(byteSource(out.bytes), {
    ...simple(),
    async consumeFile() {
      throw new Error('no payload');
    },
  });
  expect(result.counts).toEqual([0, 7, 1, 2, 0]);
});
it('rejects incomplete and overlapping indivisible workspaces', async () => {
  await expect(
    write(
      { ...simple(), snapshots: [], assertStable: guard },
      (async function* () {
        yield* workspaceChannel(false, true);
        yield* emptyChannel();
      })(),
    ),
  ).rejects.toThrow('required workspace');
  await expect(
    write(
      { ...simple(), snapshots: [], assertStable: guard },
      (async function* () {
        yield* workspaceChannel();
        yield* workspaceChannel(true);
      })(),
    ),
  ).rejects.toThrow('Overlapping upsert');
});
it('does not let a complete workspace split ownership across partitions', async () => {
  const options = simple();
  options.model = resolveModel(
    [
      'model',
      1,
      'gradle',
      ['.mammoth/**'],
      [
        ['one', [workspace + '/metadata.bin'], ['.mammoth/**'], 'aggregate', null, 'default', 0],
        [
          'two',
          [workspace + '/results.bin', workspace + '/transformed/**'],
          ['.mammoth/**'],
          'aggregate',
          null,
          'default',
          0,
        ],
      ],
    ],
    '',
    1,
  );
  await expect(
    write(
      { ...options, snapshots: [], assertStable: guard },
      (async function* () {
        yield* workspaceChannel();
        yield* emptyChannel();
      })(),
    ),
  ).rejects.toThrow('Split workspace');
});

it('reader independently rejects upsert/usage overlap before the now-invalid trailing seal', async () => {
  const out = await write(
    { ...simple(), snapshots: [], assertStable: guard },
    simpleEvents(0, 'b'),
  );
  const raw = gunzipSync(out.bytes);
  let changed = false;
  // Bounded fixture mutation only; never a second production TAR interpretation.
  for (let at = 0; at + 512 <= raw.length;) {
    const size = parseInt(raw.toString('ascii', at + 124, at + 136), 8) || 0;
    const name = raw.toString('utf8', at, at + 100).split('\0')[0];
    if (name.startsWith('.mammoth-meta/')) {
      const body = raw.toString('utf8', at + 512, at + 512 + size),
        records = body.split('\n');
      const index = records.findIndex((record) => record.startsWith('["used",'));
      if (index >= 0) {
        const tuple = JSON.parse(records[index]);
        tuple[2] = 'a';
        records[index] = JSON.stringify(tuple);
        const replacement = Buffer.from(records.join('\n'));
        expect(replacement.length).toBe(size);
        replacement.copy(raw, at + 512);
        changed = true;
        break;
      }
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  expect(changed).toBe(true);
  await expect(
    readWorkerArchive(byteSource(gzipSync(raw)), {
      ...simple(),
      async consumeFile({ body }) {
        for await (const b of body) {
          void b;
        }
      },
    }),
  ).rejects.toThrow('Overlapping upsert');
});
it('cleans the writer when validation or iterator retirement fails', async () => {
  const invalid: WorkerWriter = {
    ...simple(),
    context: [...context],
    snapshots: [],
    assertStable: guard,
  };
  const sink = new Writable({
    write(_b, _e, cb) {
      cb();
    },
  });
  await expect(writeWorkerArchive(sink, invalid, () => simpleEvents())).rejects.toThrow(
    'build tool',
  );
  expect(sink.destroyed).toBe(true);
  expect((invalid.membership as FixtureMembership).disposed).toBe(true);
  const options = { ...simple(), snapshots: [], assertStable: guard };
  const events = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          throw new Error('iterator failed');
        },
        async return() {
          throw new Error('retirement failed');
        },
      };
    },
  };
  await expect(
    writeWorkerArchive(
      new Writable({
        write(_b, _e, cb) {
          cb();
        },
      }),
      options,
      () => events,
    ),
  ).rejects.toThrow();
  expect((options.membership as FixtureMembership).disposed).toBe(true);
  expect(options.budget.retained).toBe(0);
});

it('binds meaningful empty-directory owners as well as workspace file owners', async () => {
  const options = simple();
  options.model = resolveModel(
    [
      'model',
      1,
      'gradle',
      ['.mammoth/**'],
      [
        [
          'data',
          [workspace + '/**'],
          ['.mammoth/**', workspace + '/transformed/**'],
          'aggregate',
          null,
          'default',
          0,
        ],
        [
          'outputs',
          [workspace + '/transformed/**'],
          ['.mammoth/**'],
          'aggregate',
          null,
          'default',
          0,
        ],
      ],
    ],
    '',
    1,
  );
  await expect(
    write(
      { ...options, snapshots: [], assertStable: guard },
      (async function* () {
        yield* workspaceChannel();
        yield* emptyChannel();
      })(),
    ),
  ).rejects.toThrow('Split workspace');
  expect(options.budget.retained).toBe(0);
});
it('rejects unowned empty branches while preserving an explicit empty channel root', async () => {
  const options = expected();
  await expect(
    write(
      { ...options, snapshots: [], assertStable: guard },
      (async function* (): AsyncGenerator<WorkerEvent> {
        yield { type: 'channel-open' };
        yield { type: 'dir-open', path: '' };
        yield { type: 'dir-open', path: 'unowned' };
        yield { type: 'dir-close', path: 'unowned' };
      })(),
    ),
  ).rejects.toThrow('Unowned');
  expect(options.budget.retained).toBe(0);
});

it('rejects a directory-only workspace without its complete-unit wrapper', async () => {
  await expect(
    write(
      { ...simple(), snapshots: [], assertStable: guard },
      (async function* () {
        yield { type: 'channel-open' };
        for (const path of ['', 'caches', 'caches/8.10', 'caches/8.10/transforms', workspace]) {
          yield { type: 'dir-open', path };
        }
        yield { type: 'dir-close', path: workspace };
      })(),
    ),
  ).rejects.toThrow('complete unit wrapper');
});
it('rejects unsupported workspace surfaces instead of treating them as ordinary files', async () => {
  await expect(
    write(
      { ...simple(), snapshots: [], assertStable: guard },
      (async function* () {
        yield { type: 'channel-open' };
        const root = 'caches/8.10/transforms/not-a-hash';
        for (const path of ['', 'caches', 'caches/8.10', 'caches/8.10/transforms', root]) {
          yield { type: 'dir-open', path };
        }
        yield {
          type: 'file',
          path: root + '/file',
          size: 0,
          mode: 420,
          mtimeMs: 0,
          bytes: (async function* () {})(),
          assertStable: guard,
        };
      })(),
    ),
  ).rejects.toThrow('Unsupported workspace');
});
it('disposes replay storage even if iterator retirement throws', async () => {
  const spool = new FixtureMembership();
  spool.seal = async () => () => ({
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          return index < spool.rows.length
            ? { done: false, value: spool.rows[index++] }
            : { done: true, value: undefined };
        },
        async return(): Promise<IteratorResult<Value>> {
          throw new Error('retirement');
        },
      };
    },
  });
  const options = { ...expected(), membership: spool };
  await expect(read(traceArchive(workerTrace('W1')), options)).rejects.toThrow('retirement');
  expect(spool.disposed).toBe(true);
  expect(options.budget.retained).toBe(0);
});
it('aborts a pending membership read and disposes its storage', async () => {
  const spool = new FixtureMembership(),
    controller = new AbortController();
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  spool.seal = async () => () => ({
    [Symbol.asyncIterator]() {
      return {
        next() {
          entered();
          return new Promise<IteratorResult<Value>>(() => {});
        },
        async return() {
          return { done: true as const, value: undefined };
        },
      };
    },
  });
  const options = { ...expected(), membership: spool };
  const operation = readWorkerArchive(
    byteSource(traceArchive(workerTrace('W1'))),
    {
      ...options,
      async consumeFile({ body }) {
        for await (const chunk of body) {
          void chunk;
        }
      },
    },
    controller.signal,
  );
  const assertion = expect(operation).rejects.toThrow('stop replay');
  await pending;
  controller.abort(new Error('stop replay'));
  await assertion;
  expect(spool.disposed).toBe(true);
  expect(options.budget.retained).toBe(0);
});
it('aborts a pending body producer and retires the iterator', async () => {
  const controller = new AbortController();
  let entered!: () => void,
    retired = false;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const options = { ...simple(), snapshots: [], assertStable: guard };
  const operation = writeWorkerArchive(
    new Writable({
      write(_b, _e, cb) {
        cb();
      },
    }),
    options,
    async function* () {
      yield { type: 'channel-open' };
      yield { type: 'dir-open', path: '' };
      yield {
        type: 'file',
        path: 'file',
        size: 1,
        mode: 420,
        mtimeMs: 0,
        assertStable: guard,
        bytes: {
          [Symbol.asyncIterator]() {
            return {
              next() {
                entered();
                return new Promise<IteratorResult<Uint8Array>>(() => {});
              },
              async return() {
                retired = true;
                return { done: true as const, value: undefined };
              },
            };
          },
        },
      };
    },
    controller.signal,
  );
  const assertion = expect(operation).rejects.toThrow();
  await pending;
  controller.abort(new Error('stop body'));
  await assertion;
  expect(retired).toBe(true);
  expect(options.budget.retained).toBe(0);
});
it.each([true, false])(
  'checks Maven cross-channel publication roots (overlap=%s)',
  async (overlap) => {
    const model = resolveModel(
      [
        'model',
        1,
        'maven',
        ['.mammoth/**'],
        [
          ['data', ['repository/**/*.jar'], ['.mammoth/**'], 'aggregate', null, 'default', 0],
          [
            'metadata',
            ['repository/**/_remote.repositories'],
            ['.mammoth/**'],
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
    const options = { ...expected(), model, snapshots: ['metadata'], assertStable: guard };
    async function* channel(root: string, name: string): AsyncGenerator<WorkerEvent> {
      yield { type: 'channel-open' };
      for (const path of ['', 'repository', root]) {
        yield { type: 'dir-open', path };
      }
      yield { type: 'unit-open', unit: ['maven-directory', root, 'direct'] };
      yield {
        type: 'file',
        path: root + '/' + name,
        size: 0,
        mode: 420,
        mtimeMs: 0,
        bytes: (async function* () {})(),
        assertStable: guard,
      };
      yield { type: 'unit-close' };
      for (const path of [root, 'repository', '']) {
        yield { type: 'dir-close', path };
      }
      yield { type: 'channel-close' };
    }
    const operation = write(
      options,
      (async function* () {
        yield* channel('repository/g', 'a.jar');
        yield* emptyChannel();
        yield* channel(overlap ? 'repository/g' : 'repository/h', '_remote.repositories');
      })(),
    );
    if (overlap) {
      await expect(operation).rejects.toThrow('Mixed Maven publication');
    } else {
      const out = await operation;
      await read(out.bytes, { ...expected(), model });
    }
  },
);

it('rejects a missing workspace wrapper on the independent reader path', async () => {
  const options = simple();
  const trace: Value[][] = [
    [
      'identity',
      [
        'identity',
        1,
        'worker-tar-v3',
        'gzip',
        options.context,
        options.model.id,
        options.model.family,
        [],
      ],
    ],
    ['control', 1, ['channel-open', 0, 'aggregate', null]],
  ];
  let sequence = 1;
  for (const path of ['', 'caches', 'caches/8.10', 'caches/8.10/transforms', workspace]) {
    trace.push(['control', ++sequence, ['dir-open', 0, path]]);
  }
  trace.push(['control', sequence + 1, ['dir-close', 0, workspace]]);
  await expect(read(traceArchive(trace), options)).rejects.toThrow('complete unit wrapper');
  expect(options.budget.retained).toBe(0);
});

it('owns retained basenames without retaining each long full-path backing string', () => {
  const program = buildSync({
    stdin: {
      contents: `
    import {WorkingBudget} from '../../../../src/cache/streaming/codec/working-budget';
    import {TreeState} from '../../../../src/cache/streaming/store/tree-state';
    global.gc(); const before=process.memoryUsage().heapUsed;
    const tree=new TreeState(new WorkingBudget());
    const parent='p'.repeat(14000); tree.open(''); tree.open(parent);
    for(let i=0;i<1000;i++) tree.file(parent+'/'+String(i).padStart(19,'0'));
    global.gc(); const growth=process.memoryUsage().heapUsed-before;
    if(growth>6*1024*1024) throw Error('Retained full paths: '+growth);
    tree.dispose();
  `,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  execFileSync(process.execPath, ['--expose-gc'], {
    input: program.outputFiles[0].contents,
    timeout: 10000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
});
it('rejects an unsupported workspace-surface empty leaf', async () => {
  await expect(
    write(
      { ...simple(), snapshots: [], assertStable: guard },
      (async function* () {
        yield { type: 'channel-open' };
        const paths = [
          '',
          'caches',
          'caches/8.10',
          'caches/8.10/transforms',
          'caches/8.10/transforms/not-a-hash',
        ];
        for (const path of paths) {
          yield { type: 'dir-open', path };
        }
        yield { type: 'dir-close', path: paths[4] };
      })(),
    ),
  ).rejects.toThrow('Unsupported workspace');
});

it('rejects snapshot upsert overlapping an aggregate usage-only Maven unit', async () => {
  const model = resolveModel(
    [
      'model',
      1,
      'maven',
      ['.mammoth/**'],
      [
        ['data', ['repository/**/*.jar'], ['.mammoth/**'], 'aggregate', null, 'default', 0],
        [
          'metadata',
          ['repository/**/_remote.repositories'],
          ['.mammoth/**'],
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
  await expect(
    write(
      { ...expected(), model, snapshots: ['metadata'], assertStable: guard },
      (async function* (): AsyncGenerator<WorkerEvent> {
        yield* emptyChannel();
        for (const usage of [true, false]) {
          yield { type: 'channel-open' };
          for (const path of ['', 'repository', 'repository/g']) {
            yield { type: 'dir-open', path };
          }
          yield {
            type: usage ? 'used-unit-open' : 'unit-open',
            unit: ['maven-directory', 'repository/g', 'direct'],
          };
          if (usage) {
            yield { type: 'used', name: 'a.jar' };
          } else {
            yield {
              type: 'file',
              path: 'repository/g/_remote.repositories',
              size: 0,
              mode: 420,
              mtimeMs: 0,
              bytes: (async function* () {})(),
              assertStable: guard,
            };
          }
          yield { type: usage ? 'used-unit-close' : 'unit-close' };
          for (const path of ['repository/g', 'repository', '']) {
            yield { type: 'dir-close', path };
          }
          yield { type: 'channel-close' };
        }
      })(),
    ),
  ).rejects.toThrow('Mixed Maven publication');
});

it('rejects unknown Gradle layouts in imported archives rather than applying local discovery filtering', async () => {
  const options = simple();
  // Valid framing/hierarchy; the unknown ordinary file must fail before any trailing seal.
  const trace: Value[][] = [
    [
      'identity',
      [
        'identity',
        1,
        'worker-tar-v3',
        'gzip',
        [...options.context],
        options.model.id,
        options.model.family,
        [],
      ],
    ],
    ['control', 1, ['channel-open', 0, 'aggregate', null]],
  ];
  for (const [i, path] of ['', 'caches', 'caches/transforms-3'].entries()) {
    trace.push(['control', i + 2, ['dir-open', 0, path]]);
  }
  trace.push(['file', 0, ['header', 0, 'caches/transforms-3/body', 'file', 0, 420, 0], '']);
  await expect(read(traceArchive(trace), options)).rejects.toThrow(
    'Unsupported workspace-surface contribution',
  );
  expect(options.budget.retained).toBe(0);
});

// Separate framed-JSON oracle: ordinary vector values contain no control scalars.
function eventDigest(domain: string, rows: Value[]) {
  const hash = createHash('sha256').update('mammoth:' + domain + ':1\0');
  for (const row of rows) {
    const bytes = Buffer.from(JSON.stringify(row)),
      size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(size).update(bytes);
  }
  return hash.digest('hex');
}
it.each(['channel', 'archive'] as const)(
  'binds a valid-looking changed effective header through the %s seal without a standalone header hash',
  async (boundary) => {
    const trace = workerTrace('W1'),
      files = trace.filter((row) => row[0] === 'file');
    (files[1][2] as Value[])[6] = 1700000000124;
    const unitClose = trace.find(
      (row) => row[0] === 'control' && (row[2] as Value[])[0] === 'unit-close',
    )![2] as Value[];
    const facts: Value[] = [['unit', 'maven-directory', 'repository/g', 'direct']];
    for (const wrapped of files) {
      const header = wrapped[2] as Value[];
      facts.push([
        'file',
        header[2],
        'data',
        header[4],
        header[5],
        header[6],
        createHash('sha256')
          .update(Buffer.from(String(wrapped[3]), 'hex'))
          .digest('hex'),
      ]);
    }
    facts.push(['unit-end', 'maven-directory', 'repository/g']);
    unitClose[5] = eventDigest('unit-semantic', facts);
    if (boundary === 'archive') {
      const rows: Value[] = [];
      let collecting = false,
        sha = '';
      for (const wrapped of trace) {
        if (wrapped[0] === 'control') {
          const control = wrapped[2] as Value[];
          if (control[0] === 'channel-open' && control[1] === 0) {
            collecting = true;
          }
          if (collecting && control[0] === 'channel-close') {
            sha = eventDigest('channel-events', rows);
            control[3] = sha;
            break;
          }
          if (collecting) {
            rows.push(control);
          }
        } else if (collecting && wrapped[0] === 'file') {
          rows.push(wrapped[2]);
        }
      }
      ((trace.at(-1)![1] as Value[])[5] as Value[][])[0][4] = sha;
    }
    const options = expected();
    await expect(read(traceArchive(trace), options)).rejects.toThrow(
      boundary === 'channel' ? 'channel summary' : 'final seal',
    );
    expect(options.budget.retained).toBe(0);
  },
);
it('writes and reads empty and nonempty files with zero standalone header-domain hashes and unchanged body bytes', async () => {
  const options = expected(),
    hash = vi.spyOn(encoding, 'H');
  let bodyStreamsStarted = 0,
    bodyBytes = 0;
  async function* countedEvents(): AsyncGenerator<WorkerEvent> {
    for await (const event of eventsFromTrace(workerTrace('W1'))) {
      if (event.type !== 'file') {
        yield event;
        continue;
      }
      const source = event.bytes;
      yield {
        ...event,
        bytes: (async function* () {
          bodyStreamsStarted++;
          for await (const chunk of source) {
            bodyBytes += chunk.length;
            yield chunk;
          }
        })(),
      };
    }
  }
  const work = { tarBytes: 0, controlMembers: 0, controlBodyBytes: 0 };
  try {
    const output = await write(
        { ...options, snapshots: ['metadata'], assertStable: guard, work },
        countedEvents(),
      ),
      decoded = await read(output.bytes);
    expect(bodyStreamsStarted).toBe(2);
    expect(bodyBytes).toBe(3);
    const controls = workerTrace('W1')
      .filter((row) => row[0] !== 'file')
      .map((row) => (row[0] === 'control' ? row[2] : row[1]));
    // identity.json, 1.ndjson, 6.ndjson, 7.ndjson and complete.json.
    expect(work.controlMembers).toBe(5);
    expect(work.controlBodyBytes).toBe(
      controls.reduce<number>((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)) + 1, 0),
    );
    expect(decoded.fileBytes).toBe(3);
    expect(decoded.result.counts[0]).toBe(2);
    expect(decoded.result.counts[4]).toBe(3);
    const metadata = workerTrace('W1').find(
      (row) => row[0] === 'control' && (row[2] as Value[])[0] === 'file-meta',
    )![2] as Value[];
    expect(metadata).toHaveLength(5);
    const old = [...metadata];
    old.splice(3, 0, '0'.repeat(64));
    expect(encoding.encodeRecord(old).length - encoding.encodeRecord(metadata).length).toBe(67);
    expect(hash.mock.calls.filter(([domain]) => domain === 'header')).toEqual([]);
    expect(options.budget.retained).toBe(0);
  } finally {
    hash.mockRestore();
  }
});
