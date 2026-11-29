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
 * The prepare-to-post handoff stream: one header and one `partition` row per model
 * partition, in model order.
 *
 * Header v5: `['handoff', 5, currentRef, defaultRef | null, captureTemp | null,
 * retentionDays, cleanup, gcAgeMs | null, [generationKey, generationRef] | null,
 * activityRef, buildCutoffMs, workerCount, gradleSeed | null, overlay | null,
 * publisherOverlayBaseline | null, sweep | null]` (v4 stops after `gradleSeed`). Rows:
 * `['partition', id, available|empty|cold|miss, provenance | null, snapshot | null]`.
 * See [invocation bindings and operational capture](
 * ../../../../docs/dev/cache-lifecycle-protocol.md#invocation-bindings-and-operational-capture).
 */

import { cacheInvocationSnapshotPrefix } from '../../metadata-paths';
import { z } from 'zod';
import { ownedPathSchema, type LocalCodec, type Policy } from '../store/local-schema';
import { dependencyLayerSchema } from './dependency-layer-descriptor';
import type { BuildToolLifecycle } from '../../../build-tool/lifecycle-types';
// Layering: imports from higher layer(s) `overlay/`, `metadata/`; see ../README.md#known-upward-imports.
import { overlaySchema, publisherOverlayAllowed } from '../overlay/overlay';
import { nameSchema, positiveSchema, uintSchema, nativeIdentitySchema } from '../codec/schema';
import { objectRefSchema, keySchema } from '../codec/native-records';
import {
  pinnedPartitionMetadataSchema,
  decodePinnedPartitionMetadata,
} from '../metadata/partition-metadata';
import { encodeRecord, equal, type Value } from '../codec/encoding';
import type { OwnedStore, Reference } from '../store/owned-store';
import type { NativeOperationOptions } from '../native/native-operation';
import type { MetadataGeneration } from '../metadata/metadata-base-records';
import type { ResolvedModel } from '../codec/model';

export type PublisherSweep = readonly [
  mode: 'complete' | 'forced',
  gcCutoffMs: number,
  activity: Reference | null,
  baseline: Reference,
];

export function handoffSchemas(codec: LocalCodec) {
  const { invocation, model } = codec.options,
    partition = codec.schemas.partition,
    ref = codec.schemas.ref;
  const origin = z.union([
    z.tuple([z.literal('base'), objectRefSchema.nullable()]),
    z.tuple([z.literal('worker'), nameSchema]),
    z.tuple([z.literal('local'), z.literal(invocation)]),
    z.tuple([z.literal('empty'), z.enum(['miss', 'cold', 'generation'])]),
  ]);
  const snapshotPrefix = cacheInvocationSnapshotPrefix(invocation);
  const snapshot = z
    .tuple([
      z.literal('snapshot'),
      ownedPathSchema(invocation).refine((root) => {
        const suffix = root.slice(snapshotPrefix.length);
        const parts = suffix.split('/');
        return (
          root.startsWith(snapshotPrefix) &&
          parts.length === 2 &&
          /^[a-f0-9-]{36}$/.test(parts[0]) &&
          partition.safeParse(parts[1]).success
        );
      }),
      nativeIdentitySchema,
      nativeIdentitySchema,
      origin,
    ])
    .refine((row) => row[2][2] === 'directory' && row[3][2] === 'directory');
  const headerFields = [
    nameSchema,
    nameSchema.nullable(),
    nameSchema.nullable(),
    positiveSchema,
    z.enum(['enabled', 'disabled']),
    positiveSchema.nullable(),
    z.tuple([keySchema, ref('generation')]).nullable(),
    ref('activity'),
    uintSchema,
    uintSchema.max(16),
    dependencyLayerSchema(invocation).nullable(),
  ] as const;
  const header = z
    .union([
      z.tuple([z.literal('handoff'), z.literal(4), ...headerFields]),
      z.tuple([
        z.literal('handoff'),
        z.literal(5),
        ...headerFields,
        overlaySchema(invocation).nullable(),
        z.enum(['pristine', 'other']).nullable(),
        z
          .union([
            z.literal('worker-capture'),
            z.tuple([
              z.enum(['complete', 'forced']),
              uintSchema,
              ref('activity').nullable(),
              ref('sweep-baseline'),
            ]),
          ])
          .nullable(),
      ]),
    ])
    .refine((row) => row[2] !== row[3]);
  const entry = z
    .tuple([
      z.literal('partition'),
      partition,
      z.enum(['available', 'empty', 'cold', 'miss']),
      z
        .union([
          pinnedPartitionMetadataSchema,
          z.tuple([z.literal('restored-object'), objectRefSchema]),
        ])
        .nullable(),
      snapshot.nullable(),
    ])
    .superRefine((row, ctx) => {
      const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
      if ((row[2] === 'available' || row[2] === 'empty') !== (row[3] !== null)) {
        bad('Availability/pin mismatch.');
      }
      if (row[3]?.[0] === 'restored-object') {
        if (
          row[2] !== 'available' ||
          codec.options.model.tuple[2] !== 'gradle' ||
          model.partitions.find((p) => p[0] === row[1])?.[3] !== 'aggregate' ||
          (codec.options.access !== 'read-only' && codec.options.role !== 'distributed-worker')
        ) {
          bad('Unexpected omitted base reuse summary.');
        }
      } else if (row[3]) {
        equal(
          row[3].slice(3, 7),
          [invocation, model.family, model.id, row[1]],
          'handoff pin identity',
        );
        if ((row[2] === 'empty') !== (row[3][7] === null)) {
          bad('Empty pin/object mismatch.');
        }
      }
      if (row[4]) {
        if (!row[4][1].endsWith('/' + row[1])) {
          bad('Snapshot partition/root mismatch.');
        }
        if (model.partitions.find((p) => p[0] === row[1])?.[3] !== 'single-writer') {
          bad('Snapshot for aggregate partition.');
        }
      }
    });
  return { header, entry, snapshot, origin };
}
export type HandoffHeader = z.infer<ReturnType<typeof handoffSchemas>['header']>;

export type HandoffEntry = z.infer<ReturnType<typeof handoffSchemas>['entry']>;

/** True when every aggregate partition has a restored baseline usable for a dependency sweep. */
export function hasCompleteSweepBaseline(
  model: ResolvedModel,
  entries: readonly HandoffEntry[],
): boolean {
  return (
    entries.length === model.partitions.length &&
    entries.every(
      (entry, i) =>
        model.partitions[i][3] !== 'aggregate' || entry[2] === 'available' || entry[2] === 'empty',
    )
  );
}

export type SnapshotDescriptor = z.infer<ReturnType<typeof handoffSchemas>['snapshot']>;

/** Framing validates exactly one bounded header and the ordered O(P) handoff. */
export class HandoffGrammar {
  private count = 0;
  private readonly schemas;

  constructor(private readonly codec: LocalCodec) {
    this.schemas = handoffSchemas(codec);
  }

  accept(value: Value): void {
    if (!this.count) {
      this.schemas.header.parse(value);
    } else {
      const entry = this.schemas.entry.parse(value);
      if (entry[1] !== this.codec.options.model.partitions[this.count - 1]?.[0]) {
        throw new Error('Handoff partition order/completeness mismatch.');
      }
    }
    this.count++;
  }

  finish(): void {
    if (this.count !== this.codec.options.model.partitions.length + 1) {
      throw new Error('Incomplete handoff.');
    }
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      freeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
/**
 * A read, frozen handoff. Data only: no decoded pin, root or index can mint a
 * process-owned source capability.
 */
export class LifecycleHandoff {
  #closed = false;

  private constructor(
    readonly header: HandoffHeader,
    private readonly store: OwnedStore,
    readonly entries: readonly HandoffEntry[],
    private readonly release: () => void,
  ) {
    freeze(header);
    freeze(entries);
  }

  static async read(
    store: OwnedStore,
    reference: Reference,
    options: NativeOperationOptions,
  ): Promise<LifecycleHandoff> {
    const schemas = handoffSchemas(store.codec),
      entries: HandoffEntry[] = [];
    let header: HandoffHeader | undefined,
      charge = 0;
    try {
      for await (const item of store.rows(
        reference,
        'handoff',
        { ...options, partition: null },
        options.signal,
      )) {
        const value = item.value;
        if (!Array.isArray(value) || value[0] === 'local-stream' || value[0] === 'local-end') {
          continue;
        }
        const bytes = 512 + encodeRecord(value).length * 8;
        options.budget.retain(bytes);
        charge += bytes;
        if (!header) {
          header = schemas.header.parse(value);
        } else {
          entries.push(schemas.entry.parse(value));
        }
      }
      if (!header || entries.length !== store.codec.options.model.partitions.length) {
        throw new Error('Incomplete handoff.');
      }
      return new LifecycleHandoff(header, store, entries, () => options.budget.release(charge));
    } catch (error) {
      options.budget.release(charge);
      throw error;
    }
  }

  assertBound(store: OwnedStore): void {
    if (this.#closed || store !== this.store) {
      throw new Error('Unbound/closed lifecycle handoff.');
    }
  }

  get publisherSweep() {
    const sweep = this.header[15];
    return Array.isArray(sweep) ? sweep : undefined;
  }

  get workerSweepCapture(): boolean {
    return this.header[15] === 'worker-capture';
  }

  checkGeneration(
    store: OwnedStore,
    generation: MetadataGeneration | null,
    policy: Policy,
    lifecycle?: BuildToolLifecycle,
  ): void {
    if (this.#closed) {
      throw new Error('Closed handoff.');
    }
    checkHandoffGeneration(store, this.header, this.entries, generation, policy, lifecycle);
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      this.release();
    }
  }
}

export function checkHandoffGeneration(
  store: OwnedStore,
  header: HandoffHeader,
  entries: readonly HandoffEntry[],
  generation: MetadataGeneration | null,
  policy: Policy,
  lifecycle?: BuildToolLifecycle,
): void {
  const { model, role, access } = store.codec.options;
  const [, , , , , , , , , , , , seed, overlay, overlayBaseline, sweep] = header;
  const worker = role === 'distributed-worker';
  if (
    sweep &&
    (!generation || seed || overlay || access !== 'writable' || header[6] !== 'enabled')
  ) {
    throw new Error('Invalid sweep handoff.');
  }
  if (sweep === 'worker-capture' && !worker) {
    throw new Error('Invalid writable sweep capture handoff.');
  }
  if (Array.isArray(sweep)) {
    if (
      worker ||
      !hasCompleteSweepBaseline(model, entries) ||
      (sweep[0] === 'forced' && role !== 'distributed-aggregator') ||
      (role === 'distributed-aggregator' && sweep[0] === 'complete' && policy[10].length === 0) ||
      sweep[2]?.[2] === header[9][2]
    ) {
      throw new Error('Invalid publisher sweep handoff.');
    }
  }
  if (
    (!overlay && overlayBaseline) ||
    (overlay &&
      (seed ||
        !generation ||
        policy[4] !== 'none' ||
        access !== 'writable' ||
        (worker
          ? overlayBaseline !== null
          : !overlayBaseline ||
            !publisherOverlayAllowed(model, policy[5] === 'timestamp', header[6] === 'enabled')) ||
        !lifecycle?.overlay?.accepts(store, overlay[10], entries)))
  ) {
    throw new Error('Invalid OverlayFS handoff.');
  }
  if (seed) {
    if (!lifecycle?.dependencyLayer) {
      throw new Error('Unsupported dependency layer handoff.');
    }
    lifecycle.dependencyLayer.check(store, seed, generation?.[11] ?? null);
    if (policy[4] !== 'none') {
      throw new Error('Layered handoff requires ordinary restore cleanup.');
    }
    for (const id of [seed[5], seed[6]]) {
      if (entries.find((e) => e[1] === id)?.[2] !== 'available') {
        throw new Error('Incomplete seed handoff.');
      }
    }
  }
  if ((generation === null) !== (header[8] === null)) {
    throw new Error('Handoff generation mismatch.');
  }
  if (generation) {
    equal(generation[11], header[8]![0], 'exact frozen generation key');
    equal(generation[3], store.codec.options.model.family, 'handoff generation family');
  }
  if (generation) {
    for (const group of generation[9]) {
      const cold = group.filter((p) => entries.find((row) => row[1] === p)?.[2] === 'cold');
      if (cold.length && cold.length !== group.length) {
        throw new Error('Partial recovery-group availability.');
      }
      // Cold groups come from a missing object or a group without compatible entries.
      if (
        cold.length &&
        !generation[8].some((entry) => entry[0] === 'object' && group.includes(entry[1])) &&
        generation[8].some((entry) => group.includes(entry[1]))
      ) {
        throw new Error('Cold recovery group has no restorable object.');
      }
    }
  }
  for (const row of entries) {
    const selected = generation?.[8].find((entry) => entry[1] === row[1]);
    if (!generation) {
      if (row[2] !== 'miss' || row[3] !== null) {
        throw new Error('Miss acquired reusable pin.');
      }
    } else if (row[3]?.[0] === 'restored-object') {
      if (
        policy[4] !== 'none' ||
        row[2] !== 'available' ||
        selected?.[0] !== 'object' ||
        (policy[3] !== 'read-only' && policy[2] !== 'distributed-worker')
      ) {
        throw new Error('Unexpected omitted base reuse summary.');
      }
      equal(row[3][1], selected[2], 'exact restored object');
    } else if (row[3]) {
      if (!selected) {
        throw new Error('Pinned partition without a generation entry.');
      }
      decodePinnedPartitionMetadata(
        encodeRecord(row[3]),
        store.codec.options.model,
        store.codec.options.invocation,
        selected,
      );
    } else if (row[2] !== 'cold') {
      throw new Error('Selected generation missing availability.');
    }
  }
}
