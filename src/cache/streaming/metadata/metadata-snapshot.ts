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
 * `MetadataSnapshot`: a private copy of a single-writer partition with its producer index,
 * borrowed by later phases and retired when the last borrower is done.
 */

import { cacheInvocationSnapshotPrefix } from '../../metadata-paths';
import { constants } from 'node:fs';
import { mkdir, open, chmod, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { OwnedStore } from '../store/owned-store';
import type { NativeOperationOptions } from '../native/native-operation';
import { settleNativeCleanup } from '../native/native-operation';
// Layering: imports from higher layer `install/`; see ../README.md#known-upward-imports.
import { InstallScratch } from '../install/install-scratch';
import {
  buildObservedInstallIndex,
  indexedNode,
  indexedEntries,
  nodeMask,
  partitionBit,
} from '../install/install-index';
import type { MetadataPublicationSource } from './metadata-publication-source';
import type { IndexedMetadataInput } from './metadata-install-context';
import { NativeReadPhase } from '../native/native-read-phase';
import { walkNative } from '../native/native-walk';
import {
  nativeIdentity,
  portableMtimeSeconds,
  sameNative,
  sameObject,
  sameRename,
  type NativeIdentity,
} from '../native/native';
import { handoffSchemas, type SnapshotDescriptor } from '../lifecycle/lifecycle-handoff';
import { retireOwnedDirectory } from '../store/owned-retirement';
import { add, type Value } from '../codec/encoding';
import { parentPath, joinPath } from '../codec/paths';

const snapshots = new WeakSet<MetadataSnapshot>();
/** Independent payload and its actual producer index; persisted descriptors are data only. */
export class MetadataSnapshot {
  #active = true;
  #borrowers = 0;
  #retired = false;

  private constructor(
    readonly store: OwnedStore,
    readonly partition: string,
    readonly nativeRoot: string,
    readonly scratch: InstallScratch,
    readonly index: number,
    readonly options: NativeOperationOptions,
    private readonly descriptor: SnapshotDescriptor,
    readonly bytes: number,
    private readonly overlaySource?: MetadataPublicationSource,
  ) {
    snapshots.add(this);
    Object.freeze(this);
  }

  static assertReceipt(snapshot: MetadataSnapshot, store: OwnedStore, partition: string): void {
    if (
      !snapshots.has(snapshot) ||
      !snapshot.#active ||
      snapshot.store !== store ||
      snapshot.partition !== partition
    ) {
      throw new Error('Unavailable independent metadata snapshot.');
    }
  }

  assertBound(store: OwnedStore, partition: string): void {
    MetadataSnapshot.assertReceipt(this, store, partition);
  }

  isOverlayCopyOf(source: MetadataPublicationSource, partition: string): boolean {
    this.assertBound(source.store, partition);
    return this.overlaySource === source;
  }

  sourceDescriptor(): SnapshotDescriptor {
    this.assertBound(this.store, this.partition);
    return structuredClone(this.descriptor);
  }

  borrow(): () => void {
    this.assertBound(this.store, this.partition);
    this.#borrowers++;
    let held = true;
    return () => {
      if (held) {
        held = false;
        this.#borrowers--;
      }
    };
  }

  async verify(
    signal: AbortSignal,
    budget = this.options.budget,
    max = this.options.maxDirectoryEntries ?? 100000,
  ): Promise<void> {
    this.assertBound(this.store, this.partition);
    signal.throwIfAborted();
    if (budget !== this.options.budget || max !== (this.options.maxDirectoryEntries ?? 100000)) {
      throw new Error('Snapshot policy/budget mismatch.');
    }
    const parent = await this.store.root.stat(parentPath(this.nativeRoot)),
      root = await this.store.root.stat(this.nativeRoot);
    if (
      !parent ||
      !root ||
      !sameObject(parent, this.descriptor[2]) ||
      parent[6] !== this.descriptor[2][6] ||
      !sameNative(root, this.descriptor[3], true)
    ) {
      throw new Error('Independent snapshot root/parent changed.');
    }
    signal.throwIfAborted();
  }

  node(offset: number) {
    this.assertBound(this.store, this.partition);
    return indexedNode(this.scratch, offset);
  }

  children(node: Parameters<typeof indexedEntries>[1]) {
    this.assertBound(this.store, this.partition);
    return indexedEntries(this.scratch, node);
  }

  static copy(
    source: MetadataPublicationSource,
    partition: string,
    origin: SnapshotDescriptor[4],
    options: NativeOperationOptions,
  ): Promise<MetadataSnapshot> {
    return MetadataSnapshot.copyFrom(source, partition, origin, options, false);
  }

  /** Owned publication staging only. Aggregate copies never enter the prepare handoff. */
  static stageOverlay(
    source: MetadataPublicationSource,
    partition: string,
    options: NativeOperationOptions,
  ): Promise<MetadataSnapshot> {
    return MetadataSnapshot.copyFrom(
      source,
      partition,
      ['local', source.store.codec.options.invocation],
      options,
      true,
    );
  }

  private static async copyFrom(
    source: MetadataPublicationSource,
    partition: string,
    origin: SnapshotDescriptor[4],
    options: NativeOperationOptions,
    publicationStaging: boolean,
  ): Promise<MetadataSnapshot> {
    source.assert();
    const store = source.store,
      max = options.maxDirectoryEntries ?? 100000;
    if (
      source.options.budget !== options.budget ||
      (source.options.maxDirectoryEntries ?? 100000) !== max
    ) {
      throw new Error('Snapshot copy policy/budget mismatch.');
    }
    const root = source.index,
      nativeRoot = source.nativeRoot;
    const signal = options.signal ?? new AbortController().signal;
    const phase = new NativeReadPhase(store.root, nativeRoot),
      bit = partitionBit(store.codec.options.model, partition);
    return MetadataSnapshot.produce(
      store,
      partition,
      origin,
      options,
      async (target, accept) => {
        async function visit(offset: number, physicalRoot = false): Promise<void> {
          signal.throwIfAborted();
          source.assert();
          const lease = await source.node(offset);
          try {
            const node = lease.node;
            if (!physicalRoot && !(nodeMask(node) & bit)) {
              return;
            }
            const path = node[2],
              expected = node[3] as NativeIdentity,
              input = path ? joinPath(nativeRoot, path) : nativeRoot,
              output = path ? target + '/' + path : target;
            if (node[1] === 'protected') {
              throw new Error('Protected member in independent snapshot.');
            }
            if (node[1] === 'file') {
              if (store.codec.options.model.owner(path)[0] !== partition) {
                throw new Error('Snapshot file ownership mismatch.');
              }
              store.root.work.opens++;
              const handle = await open(
                store.root.resolve(output),
                constants.O_CREAT |
                  constants.O_EXCL |
                  constants.O_WRONLY |
                  (constants.O_NOFOLLOW ?? 0),
                0o600,
              );
              try {
                let bytes = 0;
                for await (const chunk of phase.read(input, expected, signal)) {
                  signal.throwIfAborted();
                  await handle.writeFile(chunk);
                  bytes += chunk.length;
                  store.root.work.writeBytes += chunk.length;
                }
                if (BigInt(bytes) !== BigInt(expected[5])) {
                  throw new Error('Snapshot copy length mismatch.');
                }
                await handle.chmod(expected[6] & 0o777);
                store.root.work.modeChanges++;
                const atime = Number(expected[7]) / 1e9;
                await handle.utimes(atime, Number(expected[8]) / 1e9);
                store.root.work.stats++;
                let native = nativeIdentity(await handle.stat({ bigint: true }));
                if (publicationStaging) {
                  const bucket = BigInt(expected[8]) / 1000000n;
                  if (BigInt(native[8]) / 1000000n !== bucket) {
                    await handle.utimes(atime, portableMtimeSeconds(Number(bucket)));
                    store.root.work.stats++;
                    native = nativeIdentity(await handle.stat({ bigint: true }));
                    if (BigInt(native[8]) / 1000000n !== bucket) {
                      throw new Error(
                        'Copied publication timestamp changed its millisecond bucket.',
                      );
                    }
                  }
                }
                if (native[3] !== store.root.binding[3] || BigInt(native[5]) !== BigInt(bytes)) {
                  throw new Error('Invalid copied snapshot native output.');
                }
                await handle.close();
                await accept(['file', path, native]);
              } finally {
                await handle.close();
              }
            } else {
              await phase.enter(input, expected);
              if (path) {
                await mkdir(store.root.resolve(output), { mode: 0o700 });
                store.root.work.directoryCreations++;
              }
              const created = store.root.statOwned(output)!;
              await accept(['dir-open', path, created]);
              for await (const edge of source.children(node)) {
                if (edge[1] === 'file') {
                  await visit(edge[2]);
                }
              }
              for await (const edge of source.children(node)) {
                if (edge[1] === 'directory') {
                  await visit(edge[2]);
                }
              }
              await phase.leave(input, expected);
              await chmod(store.root.resolve(output), expected[6] & 0o777);
              store.root.work.modeChanges++;
              await accept(['dir-close', path, store.root.statOwned(output)!]);
            }
          } finally {
            lease.release();
          }
        }
        await visit(root, true);
      },
      publicationStaging ? source : undefined,
    );
  }

  /**
   * Snapshot of a single-writer partition after the worker install consumed its staging. The
   * staged root becomes the snapshot by one rename; only entries install moved into the live
   * tree are copied back, after checking they are the staged objects. Staging needs no
   * further identity checks (threat model §5b).
   */
  static adoptInstalled(
    input: IndexedMetadataInput,
    origin: SnapshotDescriptor[4],
    options: NativeOperationOptions,
  ): Promise<MetadataSnapshot> {
    const context = input.context,
      store = context.store,
      partition = input.partition,
      staged = input.nativeRoot,
      bit = partitionBit(store.codec.options.model, partition),
      signal = options.signal ?? new AbortController().signal;
    // The install closed the context's routing; its index scratch stays open until disposal.
    if (input.upstream.kind !== 'verified-worker' || options.budget !== context.budget) {
      throw new Error('Snapshot adoption requires a verified worker input.');
    }
    const owned = (path: string) => store.root.statOwned(path);
    return MetadataSnapshot.produce(
      store,
      partition,
      origin,
      options,
      async (target, accept) => {
        const stagedRoot = owned(staged);
        if (stagedRoot?.[2] === 'directory') {
          await rename(store.root.resolve(staged), store.root.resolve(target));
          store.root.work.renames++;
        } else if (stagedRoot) {
          throw new Error('Staged snapshot root is not a directory.');
        }
        // A missing staged root or directory was installed whole: `visit` recreates it and
        // copies its files back from the live tree.
        async function visit(offset: number, root = false): Promise<void> {
          signal.throwIfAborted();
          const lease = await indexedNode(context.scratch, offset);
          try {
            const node = lease.node;
            if (!root && !(nodeMask(node) & bit)) {
              return;
            }
            const path = node[2],
              expected = node[3] as NativeIdentity,
              output = path ? target + '/' + path : target;
            if (node[1] === 'protected') {
              throw new Error('Protected member in independent snapshot.');
            }
            const current = owned(output);
            if (node[1] === 'file') {
              if (store.codec.options.model.owner(path)[0] !== partition) {
                throw new Error('Snapshot file ownership mismatch.');
              }
              if (current) {
                if (!sameObject(current, expected)) {
                  throw new Error('Staged snapshot member is not the staged object.');
                }
                await accept(['file', path, current]);
              } else {
                await accept(['file', path, await copyInstalled(path, output, expected)]);
              }
              return;
            }
            const created = !current;
            if (created) {
              await mkdir(store.root.resolve(output), { mode: 0o700 });
              store.root.work.directoryCreations++;
            } else if (current[2] !== 'directory' || !sameObject(current, expected)) {
              throw new Error('Staged snapshot directory is not the staged object.');
            }
            await accept(['dir-open', path, created ? owned(output)! : current]);
            for await (const edge of indexedEntries(context.scratch, node)) {
              if (edge[1] === 'file') {
                await visit(edge[2]);
              }
            }
            for await (const edge of indexedEntries(context.scratch, node)) {
              if (edge[1] === 'directory') {
                await visit(edge[2]);
              }
            }
            if (created) {
              await chmod(store.root.resolve(output), expected[6] & 0o777);
              store.root.work.modeChanges++;
            }
            await accept(['dir-close', path, owned(output)!]);
          } finally {
            lease.release();
          }
        }
        // Install moved this object into the live tree; copy it back by its staged identity.
        async function copyInstalled(
          path: string,
          output: string,
          expected: NativeIdentity,
        ): Promise<NativeIdentity> {
          store.root.work.opens += 2;
          const from = await open(
            store.root.resolve(path),
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          );
          try {
            // Checked on the opened handle, so the bytes read are the staged object. Install
            // renamed it there, and on Windows a rename into a just-vacated name can take over
            // that name's creation time (file tunneling), so only the rename's times may differ.
            store.root.work.stats++;
            const live = await from.stat({ bigint: true });
            if (live.nlink !== 1n || !sameRename(expected, nativeIdentity(live))) {
              throw new Error('Installed snapshot member is not the staged object.');
            }
            const to = await open(
              store.root.resolve(output),
              constants.O_CREAT |
                constants.O_EXCL |
                constants.O_WRONLY |
                (constants.O_NOFOLLOW ?? 0),
              0o600,
            );
            try {
              let bytes = 0;
              for await (const chunk of from.createReadStream({
                autoClose: false,
                highWaterMark: 65536,
              })) {
                signal.throwIfAborted();
                await to.writeFile(chunk as Buffer);
                bytes += (chunk as Buffer).length;
              }
              store.root.work.readBytes = add(store.root.work.readBytes, bytes);
              store.root.work.writeBytes = add(store.root.work.writeBytes, bytes);
              if (BigInt(bytes) !== BigInt(expected[5])) {
                throw new Error('Snapshot copy length mismatch.');
              }
              await to.chmod(expected[6] & 0o777);
              store.root.work.modeChanges++;
              await to.utimes(Number(expected[7]) / 1e9, Number(expected[8]) / 1e9);
              store.root.work.stats++;
              const native = nativeIdentity(await to.stat({ bigint: true }));
              if (native[3] !== store.root.binding[3]) {
                throw new Error('Invalid copied snapshot native output.');
              }
              return native;
            } finally {
              await to.close();
            }
          } finally {
            await from.close();
          }
        }
        await visit(input.index, true);
      },
      undefined,
      false,
    );
  }

  static empty(
    store: OwnedStore,
    partition: string,
    origin: SnapshotDescriptor[4],
    options: NativeOperationOptions,
  ) {
    return MetadataSnapshot.produce(store, partition, origin, options, async (target, accept) => {
      const native = (await store.root.stat(target))!;
      await accept(['dir-open', '', native]);
      await accept(['dir-close', '', native]);
    });
  }

  private static async produce(
    store: OwnedStore,
    partition: string,
    origin: SnapshotDescriptor[4],
    options: NativeOperationOptions,
    produce: (target: string, accept: (value: Value) => Promise<void>) => Promise<void>,
    overlaySource?: MetadataPublicationSource,
    createTarget = true,
  ): Promise<MetadataSnapshot> {
    const part = store.codec.options.model.partitions.find((p) => p[0] === partition);
    if (!part || (!overlaySource && part[3] !== 'single-writer')) {
      throw new Error('Independent snapshot requires authoritative partition.');
    }
    options = Object.freeze({ ...options });
    const signal = options.signal ?? new AbortController().signal,
      parent = cacheInvocationSnapshotPrefix(store.codec.options.invocation) + randomUUID(),
      target = parent + '/' + partition;
    let owner: NativeIdentity | null = null,
      scratch: InstallScratch | undefined;
    try {
      // Without createTarget, `produce` places the target itself.
      await store.makeParents(createTarget ? target + '/pending' : target);
      owner = await store.root.stat(parent);
      scratch = await InstallScratch.create(store, options.budget);
      let ordinal = 0,
        payloadBytes = 0;
      const index = await buildObservedInstallIndex(
        scratch,
        store.codec.options.model,
        partition,
        signal,
        async (accept) => {
          await produce(target, async (value) => {
            const row = value as Value[];
            if (row[0] === 'file') {
              payloadBytes = add(payloadBytes, Number((row[2] as NativeIdentity)[5]));
            }
            await accept({ value, start: ordinal, end: ++ordinal, record: ordinal });
          });
        },
      );
      await scratch.flush();
      const rootNative = (await store.root.stat(target))!,
        parentNative = (await store.root.stat(parent))!;
      const descriptor = handoffSchemas(store.codec).snapshot.parse([
        'snapshot',
        target,
        parentNative,
        rootNative,
        origin,
      ]);
      signal.throwIfAborted();
      return new MetadataSnapshot(
        store,
        partition,
        target,
        scratch,
        index,
        options,
        descriptor,
        payloadBytes,
        overlaySource,
      );
    } catch (error) {
      await settleNativeCleanup(
        [
          () => scratch?.close(),
          async () => {
            if (owner) {
              await retireOwnedDirectory(store, parent, owner, options.budget);
            } else if (await store.root.stat(parent)) {
              throw new Error('Unresolved snapshot copy retained at ' + store.root.resolve(parent));
            }
          },
        ],
        error,
      );
      throw error;
    }
  }

  /** Current handoff cleanup only: checks exact private endpoints, grants no source/index authority. */
  static async retireHandoff(
    store: OwnedStore,
    supplied: SnapshotDescriptor,
    options: NativeOperationOptions,
  ): Promise<void> {
    const descriptor = handoffSchemas(store.codec).snapshot.parse(supplied),
      parent = parentPath(descriptor[1]);
    options.signal?.throwIfAborted();
    await store.root.parents(parent);
    const actualParent = await store.root.stat(parent),
      actualRoot = await store.root.stat(descriptor[1]);
    if (
      !actualParent ||
      !actualRoot ||
      !sameObject(actualParent, descriptor[2]) ||
      actualParent[6] !== descriptor[2][6] ||
      !sameNative(actualRoot, descriptor[3], true)
    ) {
      throw new Error(
        'Snapshot cleanup ownership changed; retained at ' + store.root.resolve(parent),
      );
    }
    options.signal?.throwIfAborted();
    await retireOwnedDirectory(store, parent, descriptor[2], options.budget);
  }

  /** Fresh post admission of the actual independent root; descriptor bits grant no source capability. */
  static async admit(
    store: OwnedStore,
    supplied: SnapshotDescriptor,
    options: NativeOperationOptions,
  ): Promise<MetadataSnapshot> {
    const descriptor = handoffSchemas(store.codec).snapshot.parse(supplied),
      nativeRoot = descriptor[1],
      partition = nativeRoot.slice(nativeRoot.lastIndexOf('/') + 1),
      signal = options.signal ?? new AbortController().signal,
      scratch = await InstallScratch.create(store, options.budget);
    try {
      const endpoint = async () => {
        const parent = await store.root.stat(parentPath(nativeRoot)),
          root = await store.root.stat(nativeRoot);
        if (
          !parent ||
          !root ||
          !sameObject(parent, descriptor[2]) ||
          parent[6] !== descriptor[2][6] ||
          !sameNative(root, descriptor[3], true)
        ) {
          throw new Error('Persisted snapshot root/parent changed.');
        }
      };
      await endpoint();
      let ordinal = 0,
        payloadBytes = 0;
      const index = await buildObservedInstallIndex(
        scratch,
        store.codec.options.model,
        partition,
        signal,
        async (accept) => {
          for await (const event of walkNative(store.root, nativeRoot, {
            ...options,
            logicalRoot: '',
            metadata: 'reject',
          })) {
            if (
              event.tag === 'protected-child' ||
              event.identity[3] !== store.root.binding[3] ||
              (event.tag === 'file' && event.links !== '1')
            ) {
              throw new Error('Invalid independent snapshot native member.');
            }
            if (event.tag === 'file') {
              if (store.codec.options.model.owner(event.path)[0] !== partition) {
                throw new Error('Independent snapshot partition mismatch.');
              }
              payloadBytes = add(payloadBytes, Number(event.identity[5]));
            }
            const value: Value = [
              event.tag === 'file'
                ? 'file'
                : event.tag === 'directory-open'
                  ? 'dir-open'
                  : 'dir-close',
              event.path,
              event.identity,
            ];
            await accept({ value, start: ordinal, end: ++ordinal, record: ordinal });
          }
        },
      );
      await scratch.flush();
      await endpoint();
      signal.throwIfAborted();
      return new MetadataSnapshot(
        store,
        partition,
        nativeRoot,
        scratch,
        index,
        Object.freeze({ ...options }),
        descriptor,
        payloadBytes,
      );
    } catch (error) {
      await settleNativeCleanup([() => scratch.close()], error);
      throw error;
    }
  }

  async retire(): Promise<void> {
    if (this.#retired) {
      return;
    }
    if (this.#borrowers) {
      throw new Error('Independent snapshot hierarchy still borrowed.');
    }
    await settleNativeCleanup([
      () => this.dispose(),
      () =>
        retireOwnedDirectory(
          this.store,
          parentPath(this.nativeRoot),
          this.descriptor[2],
          this.options.budget,
        ),
    ]);
    this.#retired = true;
  }

  async dispose(): Promise<void> {
    if (this.#borrowers) {
      throw new Error('Independent snapshot hierarchy still borrowed.');
    }
    if (!this.#active) {
      return;
    }
    this.#active = false;
    await this.scratch.close();
  }
}
