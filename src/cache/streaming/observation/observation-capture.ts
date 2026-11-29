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

/**
 * Post's single native capture of the managed root: it walks the tree once (running any
 * configured purge first), classifies every file by owning partition and activity, and
 * writes the frozen `observations` stream plus a scratch-backed `ObservationIndex`.
 * Row order and tuples are specified in
 * [frozen observation and GC schemas](../../../../docs/dev/cache-lifecycle-protocol.md#frozen-observation-and-gc-schemas).
 */

import type { PostAttempt } from '../lifecycle/lifecycle-attempt';
import { PartitionSummaries } from './partition-summaries';
import type { OwnedStore, Reference } from '../store/owned-store';
// Layering: imports from higher layer(s) `install/`; see ../README.md#known-upward-imports.
import { InstallScratch } from '../install/install-scratch';
import { Digest, equal, tuple, type Value } from '../codec/encoding';
import { ObservationIndex } from './observation-index';
import { walkNative, walkWork, type WalkWork } from '../native/native-walk';
import { sameNative, type NativeIdentity } from '../native/native';
import { isOverlayWhiteout, withinOverlay, type OverlayCapture } from '../overlay/overlay';
import { compareMembership } from '../store/tree-state';
import { settleNativeCleanup, type NativeOperationOptions } from '../native/native-operation';
import { baseName, parentPath } from '../codec/paths';
import { CaptureTree, type Activity, type Decision, type Node, type Edge } from './capture-tree';

const compare = (a: string, b: string, ak = 'file', bk = 'file') =>
  compareMembership(['member', ak, a], ['member', bk, b]);

export interface ObservationCaptureOptions extends NativeOperationOptions {
  /** Operation-local index returned only to the base post owner, never serialized. */
  readonly retainIndex?: boolean;
  readonly attempt: PostAttempt;
  readonly summaries?: PartitionSummaries;
  readonly overlayCapture?: OverlayCapture;
  /** Verified by the trusted lifecycle caller, not by persisted quiescence. Synchronous lifetime assertions only. */
  readonly purgeWindow?: {
    readonly root: OwnedStore['root'];
    readonly invocation: string;
    assertCurrent(): undefined;
  };
  /** Operation-local progress, including completed deletions if capture subsequently fails. No logs per file. */
  readonly onPurge?: (partition: string, outcome: 'deleted' | 'missing' | 'unsupported') => void;
  readonly onOpaqueScope?: (path: string) => void;
  readonly onCaptureInfo?: (message: string) => void;
  readonly onWarning?: (message: string) => void;
}

export interface FrozenObservation {
  readonly index?: ObservationIndex;
  readonly reference: Reference;
  readonly work: Readonly<WalkWork>;
  readonly purge: {
    readonly status: 'not-configured' | 'skipped' | 'executed';
    readonly deleted: number;
    readonly missing: number;
    readonly unsupported: number;
    readonly opaqueScopes: number;
  };
}

const capturedIndexes = new WeakMap<ObservationIndex, PostAttempt>();
/** Same-process original native capture only; serialized observations cannot recreate this loan. */
export function claimCapturedObservationIndex(
  index: ObservationIndex,
  store: OwnedStore,
): PostAttempt {
  ObservationIndex.assert(index, store);
  const attempt = capturedIndexes.get(index);
  if (!attempt) {
    throw new Error('Absent/consumed original observation capture.');
  }
  attempt.assert();
  capturedIndexes.delete(index);
  return attempt;
}

export async function captureObservations(
  store: OwnedStore,
  input: ObservationCaptureOptions,
): Promise<FrozenObservation> {
  const fallback =
    !input.summaries && input.onWarning
      ? new PartitionSummaries(store.codec.options.model, input.budget, false)
      : undefined;
  const summaries = input.summaries ?? fallback;
  let complete = false;
  try {
    const result = await capture(store, { ...input, summaries });
    complete = true;
    return result;
  } finally {
    summaries?.finishCapture(complete, input.onCaptureInfo, input.onWarning);
    fallback?.dispose();
  }
}

// Protocol: docs/dev/cache-lifecycle-protocol.md#frozen-observation-and-gc-schemas.
// The caller owns a current exclusive cache window. This does not stop Gradle/V5.
async function capture(
  store: OwnedStore,
  input: ObservationCaptureOptions,
): Promise<FrozenObservation> {
  input.attempt.assert();
  if (input.attempt.store !== store) {
    throw new Error('Observation attempt/store mismatch.');
  }
  input.attempt.claimCapture();
  const options = Object.freeze({
      ...input,
      signal: AbortSignal.any([input.attempt.signal, ...(input.signal ? [input.signal] : [])]),
    }),
    signal = options.signal ?? new AbortController().signal,
    codec = store.codec,
    model = codec.options.model;
  options.summaries?.assert(model);
  const worker = codec.options.role === 'distributed-worker';
  if (worker && options.purgeWindow) {
    throw new Error('Worker capture cannot purge.');
  }
  const configured = model.partitions.some((p) => p[7]?.length),
    purge = {
      status: !configured
        ? ('not-configured' as const)
        : options.purgeWindow
          ? ('executed' as const)
          : ('skipped' as const),
      deleted: 0,
      missing: 0,
      unsupported: 0,
      opaqueScopes: 0,
    };
  const assertWindow = (): undefined => {
    signal.throwIfAborted();
    const window = options.purgeWindow;
    if (!window || window.root !== store.root || window.invocation !== codec.options.invocation) {
      throw new Error('Unbound purge window.');
    }
    if (window.assertCurrent.constructor.name === 'AsyncFunction') {
      throw new Error('Purge lifetime assertion must be synchronous.');
    }
    if (window.assertCurrent() !== undefined) {
      throw new Error('Purge lifetime assertion must be synchronous.');
    }
  };
  if (configured && options.purgeWindow) {
    assertWindow();
  }
  signal.throwIfAborted();
  await store.assertNoIntents();
  const initial = options.attempt.state,
    bindings = options.attempt.bindings;
  if ((options.maxDirectoryEntries ?? 100000) !== bindings[8][9]) {
    throw new Error('Observation allowance differs from frozen policy.');
  }
  await options.attempt.guard();
  const sweep = options.attempt.handoff.publisherSweep;
  const inherited = sweep ? new InheritedFiles(store, sweep[3], options) : undefined;
  const importedActivity = sweep?.[2] ?? options.attempt.handoff.header[9];
  const gcCutoffMs = sweep?.[1] ?? bindings[8][6];
  const activity = new ActivityCursor(activityFacts(store, importedActivity, options)),
    tree = await InstallScratch.create(store, options.budget),
    work = walkWork(),
    summaries = options.summaries;
  const overlay = options.overlayCapture ? options.attempt.handoff.header[13] : undefined;
  const captured = new CaptureTree({
    model,
    local: codec.options,
    budget: options.budget,
    tree,
    summaries,
    cutoff: BigInt(bindings[8][7]!) * 1000000n,
    gcCutoff: gcCutoffMs === null ? null : BigInt(gcCutoffMs) * 1000000n,
    sweep: !!sweep,
    activity,
    inherited,
    overlayFile: overlay ? (path) => withinOverlay(overlay[10], path) : undefined,
    omitEmptyDirectory: options.overlayCapture?.omitEmptyDirectory,
    onOpaqueScope: configured
      ? (path) => {
          purge.opaqueScopes++;
          options.onOpaqueScope?.(path);
        }
      : undefined,
  });
  let capturedIndex: ObservationIndex | undefined;
  let failure: unknown, completed: FrozenObservation | undefined;
  const walk = walkNative(
    store.root,
    '',
    {
      ...options,
      metadata: 'exclude',
      purge:
        configured && options.purgeWindow
          ? {
              claim: (path) => model.purge(path),
              assertCurrent: assertWindow,
              outcome: (partition, outcome) => {
                purge[outcome]++;
                options.summaries?.purge(partition, outcome);
                options.onPurge?.(partition, outcome);
              },
              checkpoint: (phase) => store.fail('observation-purge-' + phase),
            }
          : undefined,
      inspectChild: captured.inspect,
      extraDirectories: options.overlayCapture?.extraDirectories,
      listDirectory: options.overlayCapture?.listDirectory,
      ignoreEntry: overlay
        ? async (path, raw) =>
            withinOverlay(overlay[10], path) &&
            String(raw.dev) === store.root.binding[3] &&
            (await isOverlayWhiteout(store, path, raw))
        : undefined,
    },
    work,
  );
  try {
    summaries?.capture(!!options.purgeWindow);
    await activity.start();
    for await (const e of walk) {
      signal.throwIfAborted();
      if (e.tag === 'protected-child') {
        continue;
      }
      if (
        e.identity[3] !== store.root.expectedDevice(e.path) ||
        (e.tag === 'file' && e.links !== '1')
      ) {
        throw new Error('Aliased/cross-device observation source.');
      }
      if (e.tag === 'directory-open') {
        await captured.open(e);
      } else if (e.tag === 'file') {
        await captured.file(e);
      } else {
        await captured.close(e);
      }
    }
    await activity.finish();
    await inherited?.finish();
    const cursor = { offset: -1, row: [] as readonly unknown[] },
      rendered = renderObservations(tree, captured.rootOffset, signal, cursor);
    if (options.retainIndex) {
      capturedIndex = await ObservationIndex.write(store, rendered, options, {
        scratch: tree,
        current: () => cursor,
      });
    }
    const reference =
      capturedIndex?.reference ??
      (await store.writeStream('observations', { ...options, partition: null }, rendered, signal));
    await store.fail('observations-candidate');
    const state = codec.schemas.documents['local-state'].parse(await store.state());
    equal(state, initial, 'observation capture state');
    await store.assertNoIntents();
    signal.throwIfAborted();
    if (configured && options.purgeWindow) {
      assertWindow();
    }
    await options.attempt.guard();
    await store.fail('observations-pointer');
    signal.throwIfAborted();
    completed = Object.freeze({
      reference: Object.freeze(reference) as Reference,
      work: Object.freeze({ ...work }),
      purge: Object.freeze({ ...purge }),
      ...(capturedIndex ? { index: capturedIndex } : {}),
    });
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    captured.release();
    await settleNativeCleanup(
      [
        () => walk.return(undefined),
        () => activity.close(),
        () => inherited?.close(),
        // A retained index owns the spool.
        () => (capturedIndex ? undefined : tree.close()),
        () => (failure === undefined ? undefined : capturedIndex?.dispose()),
      ],
      failure,
    ).catch(async (error) => {
      await settleNativeCleanup([() => capturedIndex?.dispose()], error);
      throw error;
    });
  }
  try {
    signal.throwIfAborted();
    if (configured && options.purgeWindow) {
      assertWindow();
    }
    if (capturedIndex) {
      capturedIndexes.set(capturedIndex, options.attempt);
    }
    return completed!;
  } catch (error) {
    await settleNativeCleanup([() => capturedIndex?.dispose()], error);
    throw error;
  }
}

async function* renderObservations(
  tree: InstallScratch,
  root: number,
  signal: AbortSignal,
  cursor: { offset: number; row: readonly unknown[] },
): AsyncGenerator<Value> {
  async function* edges(n: Node): AsyncGenerator<Edge> {
    for await (const r of tree.rows(n[6], n[7])) {
      signal.throwIfAborted();
      yield r as Edge;
    }
  }
  async function* facts(offset: number, direct: boolean): AsyncGenerator<Value> {
    const lease = await tree.record(offset),
      n = lease.value as Node;
    try {
      if (n[0] === 'file') {
        yield ['file', n[1], n[3], n[2]];
        return;
      }
      yield ['directory', n[1], n[2]];
      for await (const e of edges(n)) {
        if (e[5] !== null && (e[2] === 'file' || !direct)) {
          yield* facts(e[5], false);
        }
      }
    } finally {
      lease.release();
    }
  }
  async function* visit(
    offset: number,
    override?: readonly [Activity, Decision],
  ): AsyncGenerator<Value> {
    signal.throwIfAborted();
    const lease = await tree.record(offset),
      n = lease.value as Node;
    try {
      cursor.offset = offset;
      cursor.row = n;
      if (n[0] === 'file') {
        yield ['file', baseName(n[1]), n[3], n[2], override?.[0] ?? n[4], override?.[1] ?? n[5]];
        return;
      }
      // Child listings stay in the spool, which the index shares.
      yield ['dir-open', n[1], n[2]];
      const unit = n[8] !== null && !override,
        direct = n[8] === 'maven-directory';
      let selected = override,
        sha: string | undefined;
      if (unit) {
        const digest = new Digest('observation-unit');
        for await (const f of facts(offset, direct)) {
          digest.update(f);
        }
        sha = digest.digest();
        const act = direct ? n[11] : n[4],
          deletion =
            (direct ? n[12] : n[5]) === 'delete' && act === 'none' && n[10] === 1
              ? 'delete'
              : 'retain';
        selected = [act, deletion];
        yield ['unit-open', n[8], n[1], direct ? 'direct' : 'subtree', act, deletion, sha];
      }
      for await (const e of edges(n)) {
        if (e[5] !== null && (e[2] === 'file' || !direct)) {
          yield* visit(e[5], selected);
        }
      }
      if (unit) {
        yield ['unit-close', n[8], n[1], sha!];
      }
      if (direct) {
        for await (const e of edges(n)) {
          if (e[5] !== null && e[2] === 'directory') {
            yield* visit(e[5], override);
          }
        }
      }
      yield ['dir-close', n[1]];
    } finally {
      lease.release();
    }
  }
  yield* visit(root);
}

async function* activityFacts(
  store: OwnedStore,
  ref: Reference,
  options: NativeOperationOptions,
): AsyncGenerator<readonly [string, 'file' | 'unit', Activity]> {
  let path = '';
  for await (const record of store.rows(
    ref,
    'activity',
    { ...options, partition: null },
    options.signal,
  )) {
    options.signal?.throwIfAborted();
    const row = tuple(record.value);
    if (row[0] === 'dir-open') {
      path = String(row[1]);
    } else if (row[0] === 'dir-close') {
      path = parentPath(path);
    } else if (row[0] === 'unit-open') {
      yield [String(row[2]), 'unit', row[4] as Activity];
    } else if (row[0] === 'upsert' || row[0] === 'used') {
      yield [path ? path + '/' + row[1] : String(row[1]), 'file', row[0]];
    }
  }
}
class ActivityCursor {
  private readonly iterator: AsyncIterator<readonly [string, 'file' | 'unit', Activity]>;
  private head?: IteratorResult<readonly [string, 'file' | 'unit', Activity]>;

  constructor(source: AsyncIterable<readonly [string, 'file' | 'unit', Activity]>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async start() {
    this.head = await this.iterator.next();
  }

  async take(kind: 'file' | 'unit', path: string): Promise<Activity> {
    while (this.head && !this.head.done) {
      const h = this.head.value,
        c = compare(h[0], path, h[1], kind);
      if (c > 0) {
        return 'none';
      }
      this.head = await this.iterator.next();
      if (c === 0) {
        return h[2];
      }
    }
    return 'none';
  }

  async finish() {
    while (this.head && !this.head.done) {
      this.head = await this.iterator.next();
    }
  }

  async close() {
    await this.iterator.return?.();
  }
}

/** Merge admission facts with the existing files-first native observation walk. */
class InheritedFiles {
  private readonly rows: AsyncIterator<readonly [string, NativeIdentity]>;
  private head?: IteratorResult<readonly [string, NativeIdentity]>;

  constructor(store: OwnedStore, ref: Reference, options: NativeOperationOptions) {
    this.rows = (async function* () {
      for await (const record of store.rows(
        ref,
        'sweep-baseline',
        { ...options, partition: null },
        options.signal,
      )) {
        const row = tuple(record.value);
        if (row[0] === 'inherited') {
          yield [String(row[1]), row[2] as NativeIdentity] as const;
        }
      }
    })();
  }

  async matches(path: string, identity: NativeIdentity): Promise<boolean> {
    this.head ??= await this.rows.next();
    while (!this.head.done && compare(this.head.value[0], path) < 0) {
      this.head = await this.rows.next();
    }
    return (
      !this.head.done &&
      this.head.value[0] === path &&
      sameNative(this.head.value[1], identity, true)
    );
  }

  async finish(): Promise<void> {
    while (!(this.head ??= await this.rows.next()).done) {
      this.head = await this.rows.next();
    }
  }

  async close(): Promise<void> {
    await this.rows.return?.();
  }
}
