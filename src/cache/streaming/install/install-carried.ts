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
 * The live tree a completed install leaves behind, as current-tree rows, so the next install
 * plan of the same invocation needs no live-root walk.
 *
 * Paths outside the selection come from the plan's current index. Selected branch directories
 * and placed roots get one `lstat` each, because the install changed them; descendants of a
 * placed root come from its source index, since a rename leaves them unchanged. Intact source
 * directories were never indexed below their root: they stay intact nodes unless the next plan
 * reaches into them, and only then are walked. Threat model §5b: only this invocation writes
 * the live root between the install and the next plan.
 */

import { lstatSync } from 'node:fs';
import type { Value } from '../codec/encoding';
import type { WorkingBudget } from '../codec/working-budget';
import { compareName } from '../codec/paths';
import { missing, nativeIdentity, sameRename, type NativeIdentity } from '../native/native';
import type { OwnedStore } from '../store/owned-store';
import { installCurrentRows } from './install-current';
import { indexedEntries, indexedNode, nodeIsIntact, type IntactDirectory } from './install-index';
import { InstallScratch } from './install-scratch';
import type { Selection } from './install-selection';

const genuine = new WeakSet<CarriedTree>();

export class CarriedTree {
  private constructor(
    private readonly store: OwnedStore,
    private rows: InstallScratch | null,
  ) {
    genuine.add(this);
  }

  /** Called by the executor after its last batch, while the plan's indexes are readable. */
  static async capture(
    store: OwnedStore,
    scratch: InstallScratch,
    current: number,
    selection: number | null,
    budget: WorkingBudget,
    maxDirectoryEntries: number,
    signal: AbortSignal,
  ): Promise<CarriedTree> {
    const rows = await InstallScratch.create(store, budget);
    try {
      const emit = (row: Value) => rows.append(row);
      const stat = (path: string): NativeIdentity | null => {
        signal.throwIfAborted();
        store.root.work.stats++;
        try {
          return nativeIdentity(lstatSync(store.root.resolve(path), { bigint: true }));
        } catch (error) {
          if (missing(error)) {
            return null;
          }
          throw error;
        }
      };
      async function copy(offset: number): Promise<void> {
        signal.throwIfAborted();
        const { node, release } = await indexedNode(scratch, offset);
        try {
          if (node[1] === 'protected') {
            await emit(node[3]);
          } else if (node[1] === 'file') {
            await emit(['file', node[2], node[3]]);
          } else {
            await emit(['dir-open', node[2], node[3]]);
            for await (const entry of indexedEntries(scratch, node)) {
              await copy(entry[2]);
            }
            await emit(['dir-close', node[2]]);
          }
        } finally {
          release();
        }
      }
      async function source(
        offset: number,
        live: NativeIdentity | null,
        parent: NativeIdentity,
      ): Promise<void> {
        signal.throwIfAborted();
        const { node, release } = await indexedNode(scratch, offset);
        try {
          const native = live ?? (node[3] as NativeIdentity);
          if (node[1] === 'file') {
            await emit(['file', node[2], native]);
          } else if (node[1] !== 'directory') {
            throw new Error('Protected entry in a placed install source.');
          } else if (nodeIsIntact(node)) {
            await emit(['intact', node[2], native, parent, node[11]!]);
          } else {
            await emit(['dir-open', node[2], native]);
            for await (const entry of indexedEntries(scratch, node)) {
              await source(entry[2], null, native);
            }
            await emit(['dir-close', node[2]]);
          }
        } finally {
          release();
        }
      }
      async function placed(op: Selection, parent: NativeIdentity): Promise<void> {
        const live = stat(op[2]),
          { node, release } = await indexedNode(scratch, op[5]!);
        try {
          if (!live || live[2] !== op[3] || !sameRename(node[3] as NativeIdentity, live)) {
            throw new Error('Installed path is not the selected source.');
          }
        } finally {
          release();
        }
        await source(op[5]!, live, parent);
      }
      // Index and selection edges are both sorted by compareName.
      async function branch(offset: number): Promise<void> {
        signal.throwIfAborted();
        const lease = await scratch.record(offset);
        try {
          const selected = lease.value as Selection,
            path = selected[2],
            live = stat(path);
          if (selected[1] !== 'branch') {
            throw new Error('Install selection root is not a branch.');
          }
          if (!live || live[2] !== 'directory' || live[3] !== store.root.binding[3]) {
            throw new Error('Installed branch is not a directory.');
          }
          await emit(['dir-open', path, live]);
          const old = selected[6] === null ? null : await indexedNode(scratch, selected[6]);
          try {
            const previous = old ? indexedEntries(scratch, old.node) : null;
            let head = previous ? await previous.next() : null;
            for await (const value of scratch.rows(selected[8], selected[9])) {
              const edge = value as readonly Value[],
                name = String(edge[1]);
              while (head && !head.done && compareName(head.value[0], name) < 0) {
                await copy(head.value[2]);
                head = await previous!.next();
              }
              if (head && !head.done && head.value[0] === name) {
                head = await previous!.next();
              }
              const child = await scratch.record(Number(edge[2]));
              try {
                const op = child.value as Selection;
                if (op[1] === 'branch') {
                  await branch(Number(edge[2]));
                } else if (op[5] !== null) {
                  await placed(op, live);
                }
              } finally {
                child.release();
              }
            }
            while (head && !head.done) {
              await copy(head.value[2]);
              head = await previous!.next();
            }
          } finally {
            old?.release();
          }
          await emit(['dir-close', path]);
        } finally {
          lease.release();
        }
      }
      await (selection === null ? copy(current) : branch(selection));
      await rows.park();
      return new CarriedTree(store, rows);
    } catch (error) {
      await rows.close();
      throw error;
    }
  }

  /**
   * Single use: yields the rows once, then releases them. An intact directory is walked when
   * `expand` says the plan reads below it, and is otherwise yielded as an intact node.
   */
  async *take(
    store: OwnedStore,
    expand: (path: string) => Promise<boolean>,
    walk: Parameters<typeof installCurrentRows>[1],
  ): AsyncGenerator<{ value: Value; intact?: IntactDirectory }> {
    if (!genuine.has(this) || this.store !== store || !this.rows) {
      throw new Error('Carried install tree is unbound or already consumed.');
    }
    const rows = this.rows;
    this.rows = null;
    try {
      await rows.reopen();
      for await (const value of rows.rows(0, rows.position)) {
        const row = value as readonly Value[];
        if (row[0] !== 'intact') {
          yield { value };
        } else if (await expand(String(row[1]))) {
          for await (const walked of installCurrentRows(store, walk, undefined, {
            path: String(row[1]),
            parentNative: row[3] as NativeIdentity,
          })) {
            yield { value: walked };
          }
        } else {
          yield { value: ['dir-open', row[1], row[2]] };
          yield { value: ['dir-close', row[1]], intact: row[4] as IntactDirectory };
        }
      }
    } finally {
      await rows.close();
    }
  }

  async dispose(): Promise<void> {
    const rows = this.rows;
    this.rows = null;
    await rows?.close();
  }
}
