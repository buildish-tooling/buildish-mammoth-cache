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
 * `WorkerSpool` and `DiskMembership`: operation-local sequential record spools with a running
 * digest, used for usage membership and staged facts. Never recovery authority.
 */

import { z } from 'zod';
import { InstallScratch } from '../install/install-scratch';
import type { OwnedStore } from '../store/owned-store';
import { Digest, type Value } from '../codec/encoding';
import { pathSchema, uintSchema } from '../codec/schema';
import type { Membership, MembershipSpool } from './worker-state';
import type { WorkingBudget } from '../codec/working-budget';

// Protocol: docs/dev/cache-protocol.md#usage-validation.
// Unpublished operation-local sequential metadata, never a mutable Q or recovery authority.
export class WorkerSpool {
  private readonly digest = new Digest('worker-spool');
  private sealed: string | null = null;
  private count = 0;
  private readers = 0;
  private ready?: Promise<void>;
  private disposed = false;
  private writing = false;
  private failed = false;

  private constructor(private readonly scratch: InstallScratch) {}

  static async create(store: OwnedStore, budget: WorkingBudget): Promise<WorkerSpool> {
    return new WorkerSpool(await InstallScratch.create(store, budget));
  }

  get work() {
    return this.scratch.work;
  }

  tryAppend(value: Value, signal: AbortSignal): boolean {
    signal.throwIfAborted();
    if (this.sealed !== null || this.disposed || this.writing || this.failed) {
      throw new Error('Worker spool is unavailable.');
    }
    try {
      if (
        this.scratch.tryAppend(value, undefined, (bytes) =>
          this.digest.encoded(bytes.subarray(0, -1)),
        ) === null
      ) {
        return false;
      }
      this.count++;
      return true;
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }

  async append(value: Value, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.sealed !== null || this.disposed) {
      throw new Error('Worker spool is sealed/disposed.');
    }
    if (this.writing || this.failed) {
      throw new Error('Worker spool is busy/failed.');
    }
    if (this.tryAppend(value, signal)) {
      return;
    }
    this.writing = true;
    try {
      await this.scratch.append(value, undefined, (bytes) =>
        this.digest.encoded(bytes.subarray(0, -1)),
      );
      this.count++;
      signal.throwIfAborted();
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.writing = false;
    }
  }

  seal(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (this.disposed || this.sealed !== null || this.writing || this.failed) {
      throw new Error('Worker spool is unavailable.');
    }
    this.sealed = this.digest.digest();
  }

  async *batches(signal: AbortSignal): AsyncGenerator<readonly Value[]> {
    signal.throwIfAborted();
    if (this.disposed || this.sealed === null || this.failed) {
      throw new Error('Unsealed worker spool.');
    }
    this.readers++;
    const digest = new Digest('worker-spool');
    let count = 0;
    try {
      if (this.ready) {
        await this.ready;
        await this.scratch.assertStable();
      } else {
        this.ready = this.scratch.flush();
        await this.ready;
      }
      signal.throwIfAborted();
      for await (const batch of this.scratch.batches(0, this.scratch.position, signal)) {
        const values: Value[] = [];
        for (const row of batch) {
          digest.encoded(row.raw.subarray(0, -1));
          count++;
          values.push(row.value);
        }
        signal.throwIfAborted();
        yield values;
      }
      signal.throwIfAborted();
      await this.scratch.assertStable();
      if (count !== this.count || digest.digest() !== this.sealed) {
        throw new Error('Changed worker spool.');
      }
    } finally {
      this.readers--;
      if (!this.readers) {
        this.scratch.releaseReadCache();
      }
    }
  }

  async *rows(signal: AbortSignal, onClose?: () => void): AsyncGenerator<Value> {
    try {
      for await (const batch of this.batches(signal)) {
        for (const row of batch) {
          signal.throwIfAborted();
          yield row;
        }
      }
    } finally {
      onClose?.();
    }
  }

  async appendBatch(values: readonly Value[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.sealed !== null || this.disposed || this.writing || this.failed) {
      throw new Error('Worker spool is unavailable.');
    }
    this.writing = true;
    try {
      await this.scratch.appendBatch(values, (bytes) => {
        signal.throwIfAborted();
        this.digest.encoded(bytes.subarray(0, -1));
        this.count++;
      });
      signal.throwIfAborted();
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.writing = false;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.readers || this.writing) {
      throw new Error('Cannot dispose active worker spool.');
    }
    await this.scratch.close();
    this.disposed = true;
  }
}
const memberSchema = z.tuple([z.literal('member'), z.enum(['file', 'unit']), pathSchema]);
export class DiskMembership implements MembershipSpool {
  private readonly readers = new Set<AsyncGenerator<Value>>();

  private constructor(
    private readonly store: OwnedStore,
    private readonly budget: WorkingBudget,
    private readonly spool: WorkerSpool,
  ) {}

  static async create(store: OwnedStore, budget: WorkingBudget): Promise<DiskMembership> {
    return new DiskMembership(store, budget, await WorkerSpool.create(store, budget));
  }

  async append(member: Membership, signal: AbortSignal): Promise<void> {
    await this.spool.append(memberSchema.parse(member), signal);
  }

  async seal(signal: AbortSignal): Promise<() => AsyncIterable<Value>> {
    this.spool.seal(signal);
    return () => {
      const reader = this.spool.rows(signal, () => this.readers.delete(reader));
      this.readers.add(reader);
      return reader;
    };
  }

  async fork(channel: number, signal: AbortSignal): Promise<MembershipSpool> {
    signal.throwIfAborted();
    uintSchema.parse(channel);
    const fork = await DiskMembership.create(this.store, this.budget);
    if (signal.aborted) {
      await fork.dispose();
      signal.throwIfAborted();
    }
    return fork;
  }

  async dispose(): Promise<void> {
    // The rows read only owned local storage. Settle these readers before closing it.
    try {
      if (this.readers.size) {
        const results = await Promise.allSettled(
          [...this.readers].map((reader) => reader.return(undefined)),
        );
        const failed = results.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') {
          throw failed.reason;
        }
      }
    } finally {
      this.readers.clear();
      await this.spool.dispose();
    }
  }
}
