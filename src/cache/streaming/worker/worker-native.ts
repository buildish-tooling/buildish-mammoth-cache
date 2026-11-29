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
 * `WorkerNativeIndex`: final native acceptance of the staged tree (its recorded identities,
 * indexed) so the installer can consume it as a verified source.
 */

import type { OwnedStore } from '../store/owned-store';
import { InstallScratch } from '../install/install-scratch';
import { buildObservedInstallIndex, indexedNode, indexedEntries } from '../install/install-index';
import { WorkerStage, type StagedPartition } from './worker-stage';
import { tuple, type Value } from '../codec/encoding';
import { assertCompletedWorkerInputs, type WorkerMergeResult } from './worker-merge';
import { directoryBreadthError, type WorkingBudget } from '../codec/working-budget';

/**
 * The published staging as index rows. Staging is Mammoth-owned (threat model §5b): it
 * created every entry itself, checking type and device on creation, so its recorded facts
 * are the tree and it is not walked again. Only the root moved, by the publication rename.
 * The index builder relies on bounded directory pages, so breadth is still enforced here.
 */
async function* workerNativeRows(
  part: StagedPartition,
  signal: AbortSignal,
  maxDirectoryEntries: number,
): AsyncGenerator<Value> {
  const root = part.rootNative;
  if (!root) {
    throw new Error('Unpublished worker partition.');
  }
  const open: { path: string; count: number }[] = [];
  const child = () => {
    const parent = open[open.length - 1];
    if (parent && ++parent.count > maxDirectoryEntries) {
      throw directoryBreadthError(parent.path, maxDirectoryEntries, 'worker staging');
    }
  };
  for await (const value of part.facts.rows(signal)) {
    const row = tuple(value),
      path = String(row[1]);
    if (row[0] === 'file') {
      child();
      // Delta SHA has completed its verification/conflict consumer; the
      // installer/activity hierarchy carries only final native facts.
      yield ['file', path, row[3]];
    } else if (row[0] === 'directory') {
      child();
      open.push({ path, count: 0 });
      yield path === '' ? ['directory', '', root] : value;
    } else if (row[0] === 'dir-close' && open.pop()?.path === path) {
      yield path === '' ? ['dir-close', '', root] : value;
    } else {
      throw new Error('Unexpected staged worker fact.');
    }
  }
}

const nativeIndexes = new WeakSet<WorkerNativeIndex>();
/** Generic final-native acceptance; only claimWorker can grant completed-input provenance. */
export class WorkerNativeIndex {
  #active = true;
  #transferred = false;

  private constructor(
    readonly store: OwnedStore,
    readonly scratch: InstallScratch,
    readonly budget: WorkingBudget,
    readonly maxDirectoryEntries: number,
    private readonly sources: readonly { part: StagedPartition; index: number }[],
  ) {
    nativeIndexes.add(this);
  }

  static assert(source: WorkerNativeIndex, store = source.store): void {
    if (!nativeIndexes.has(source) || !source.#active || source.store !== store) {
      throw new Error('Unavailable final worker native index.');
    }
  }

  get partitions(): readonly string[] {
    WorkerNativeIndex.assert(this);
    return this.sources.map((s) => s.part.partition);
  }

  root(partition: string): number {
    WorkerNativeIndex.assert(this);
    const source = this.sources.find((s) => s.part.partition === partition);
    if (!source) {
      throw new Error('Unknown final native partition.');
    }
    return source.index;
  }

  nativeRoot(partition: string): string {
    WorkerNativeIndex.assert(this);
    const source = this.sources.find((s) => s.part.partition === partition);
    if (!source) {
      throw new Error('Unknown final native partition.');
    }
    return source.part.nativeRoot;
  }

  node(offset: number) {
    WorkerNativeIndex.assert(this);
    return indexedNode(this.scratch, offset);
  }

  children(node: Parameters<typeof indexedEntries>[1]) {
    WorkerNativeIndex.assert(this);
    return indexedEntries(this.scratch, node);
  }

  static async capture(
    store: OwnedStore,
    parts: readonly StagedPartition[],
    budget: WorkingBudget,
    signal: AbortSignal,
    maxDirectoryEntries = 100000,
  ): Promise<WorkerNativeIndex> {
    if (
      parts.length > store.codec.options.model.partitions.length ||
      new Set(parts.map((p) => p.partition)).size !== parts.length
    ) {
      throw new Error('Duplicate/unbounded final native partitions.');
    }
    const scratch = await InstallScratch.create(store, budget),
      sources: { part: StagedPartition; index: number }[] = [];
    try {
      for (const part of parts) {
        let ordinal = 0;
        const index = await buildObservedInstallIndex(
          scratch,
          store.codec.options.model,
          part.partition,
          signal,
          async (accept) => {
            for await (const value of workerNativeRows(part, signal, maxDirectoryEntries)) {
              await accept({ value, start: ordinal, end: ++ordinal, record: ordinal });
            }
          },
        );
        sources.push({ part, index });
      }
      await scratch.flush();
      signal.throwIfAborted();
      return new WorkerNativeIndex(store, scratch, budget, maxDirectoryEntries, sources);
    } catch (error) {
      try {
        await scratch.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Final native index cleanup failed.', {
          cause: cleanup,
        });
      }
      throw error;
    }
  }

  static claimWorker(
    source: WorkerNativeIndex,
    store: OwnedStore,
    result: WorkerMergeResult,
    budget: WorkingBudget,
    max: number,
    signal: AbortSignal,
  ) {
    WorkerNativeIndex.assert(source, store);
    signal.throwIfAborted();
    const completed = assertCompletedWorkerInputs(store, result);
    if (
      source.budget !== budget ||
      source.maxDirectoryEntries !== max ||
      completed.max !== max ||
      result.stage.budget !== budget
    ) {
      throw new Error('Final worker index policy mismatch.');
    }
    for (const { part } of source.sources) {
      WorkerStage.assertPublishedInstall(result.stage, store, part);
    }
    source.#active = false;
    source.#transferred = true;
    return {
      scratch: source.scratch,
      parts: source.sources.map(({ part, index }) => ({
        partition: part.partition,
        nativeRoot: part.nativeRoot,
        index,
      })),
    };
  }

  async dispose(): Promise<void> {
    this.#active = false;
    if (!this.#transferred) {
      await this.scratch.close();
    }
  }
}
