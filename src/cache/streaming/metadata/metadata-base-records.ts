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
 * Base-cache control records: the object descriptor
 * `['base-object', 2, 'native-metadata-v2', identity]` and the generation record
 * `['generation', 4, 'generation-v4', family, writerModel, lineage, writer, decision, entries,
 * groups, partitionDecisionSha, recordKey, lastDependencyGcSweepAt | null]`, whose entries carry
 * the writer's partition compatibility keys. See
 * [generation record](../../../../docs/dev/native-base-protocol.md#generation-record).
 */

import { z } from 'zod';
import { decodeRecord, encodeRecord, equal, H, rawSha, type Value } from '../codec/encoding';
import { familySchema, shaSchema } from '../codec/schema';
import { STREAMING_PROFILES } from '../codec/profiles';
import type { ResolvedModel } from '../codec/model';
import {
  checkIdentity,
  entryCompatibility,
  groupsSchema,
  identitySchema,
  keySchema,
  objectKey,
  objectRefSchema,
  recordKey,
  RecoveryGroups,
  storedGenerationEntrySchema,
  type GenerationEntry,
  type StoredGenerationEntry,
  type ObjectIdentity,
  type ObjectRef,
} from '../codec/native-records';

// Protocol: docs/dev/native-base-protocol.md#native-object-layout-and-envelope.
// This control document asserts no payload membership, body digest or portable modes.
export const metadataDescriptorSchema = z.tuple([
  z.literal('base-object'),
  z.literal(2),
  z.literal('native-metadata-v2'),
  identitySchema,
]);
export type MetadataDescriptor = z.infer<typeof metadataDescriptorSchema>;

export function assertMetadataModel(model: ResolvedModel): void {
  equal(
    model.familyProjection.slice(6),
    Object.values(STREAMING_PROFILES),
    'metadata wire profiles',
  );
}
export function createMetadataDescriptor(
  model: ResolvedModel,
  identity: ObjectIdentity,
): {
  descriptor: MetadataDescriptor;
  bytes: Buffer;
  reference: ObjectRef;
} {
  assertMetadataModel(model);
  checkIdentity(identity, model);
  const descriptor = metadataDescriptorSchema.parse([
    'base-object',
    2,
    'native-metadata-v2',
    identity,
  ]);
  const bytes = encodeRecord(descriptor);
  return {
    descriptor,
    bytes,
    reference: ['object-ref', descriptor[3], objectKey(descriptor[3]), bytes.length, rawSha(bytes)],
  };
}
export function decodeMetadataDescriptor(
  bytes: Buffer,
  reference: ObjectRef,
  model: ResolvedModel,
): MetadataDescriptor {
  assertMetadataModel(model);
  const ref = objectRefSchema.parse(reference);
  checkIdentity(ref[1], model);
  if (bytes.length !== ref[3] || rawSha(bytes) !== ref[4]) {
    throw new Error('Descriptor reference mismatch.');
  }
  const descriptor = metadataDescriptorSchema.parse(decodeRecord(bytes));
  equal(descriptor[3], ref[1], 'descriptor identity');
  return descriptor;
}
const storedGenerationSchema = z.tuple([
  z.literal('generation'),
  z.literal(4),
  z.literal('generation-v4'),
  familySchema,
  shaSchema,
  shaSchema,
  shaSchema,
  shaSchema,
  z.array(storedGenerationEntrySchema).min(1).max(64),
  groupsSchema,
  shaSchema,
  keySchema,
  z.number().int().nonnegative().safe().nullable(),
]);
/** The stored record, with every entry the writer published. */
export type StoredGeneration = z.infer<typeof storedGenerationSchema>;

/**
 * A stored generation as one reader sees it: the same fields, with only the entries whose
 * partition and compatibility key match the reader's model, in model order, and recovery
 * groups over the reader's partitions. A stored group with any non-matching member is left out
 * entirely, so its partitions appear as singleton groups without entries (cold).
 */
export type MetadataGeneration = [
  ...head: [
    'generation',
    4,
    'generation-v4',
    family: string,
    writerModel: string,
    lineage: string,
    writer: string,
    decision: string,
  ],
  entries: GenerationEntry[],
  groups: string[][],
  partitionDecisions: string,
  key: string,
  lastDependencyGcSweepAt: number | null,
];

export function metadataPartitionDecision(
  g: Pick<StoredGeneration, 3 | 4 | 5 | 6 | 7 | 8 | 9 | 12>,
): string {
  return H('partition-decisions', [
    'partition-decisions',
    4,
    g[3],
    g[4],
    g[5],
    g[6],
    g[7],
    g[8],
    g[9],
    g[12],
  ]);
}
function validate(value: Value, model: ResolvedModel): StoredGeneration {
  assertMetadataModel(model);
  encodeRecord(value);
  const g = storedGenerationSchema.parse(value);
  equal(g[3], model.family, 'generation family');
  const order = new Map(g[8].map((entry, i) => [entry[1], i]));
  if (order.size !== g[8].length) {
    throw new Error('Duplicate generation partitions.');
  }
  for (const entry of g[8]) {
    if (entry[0] === 'object') {
      equal([entry[2][1][0], entry[2][1][2]], [g[3], entry[1]], 'object identity');
    }
  }
  let previous = -1;
  for (const group of g[9]) {
    const indices = group.map((id) => order.get(id) ?? -1);
    if (indices[0] <= previous || indices.some((i, n) => i < 0 || (n > 0 && i <= indices[n - 1]))) {
      throw new Error('Recovery group order.');
    }
    previous = indices[0];
  }
  const members = g[9].flat();
  if (members.length !== g[8].length || new Set(members).size !== members.length) {
    throw new Error('Incomplete/duplicate recovery groups.');
  }
  if (model.tuple[2] !== 'maven' && g[9].some((group) => group.length !== 1)) {
    throw new Error('Non-Maven recovery groups must be singletons.');
  }
  if (g[10] !== metadataPartitionDecision(g) || g[11] !== recordKey(g[3], g[5], g[6], g[10])) {
    throw new Error('Generation decision/key mismatch.');
  }
  return g;
}

/** The reader's view of a validated stored generation. */
export function projectMetadataGeneration(
  g: StoredGeneration,
  model: ResolvedModel,
): MetadataGeneration {
  const index = new Map(model.partitions.map((p, i) => [p[0], i]));
  const stored = new Map(g[8].map((entry) => [entry[1], entry]));
  const byIndex = (a: string, b: string) => index.get(a)! - index.get(b)!;
  const kept = g[9]
    .filter((group) =>
      group.every((id) => model.compatibility.get(id) === entryCompatibility(stored.get(id)!)),
    )
    .map((group) => [...group].sort(byIndex));
  const restorable = new Set(kept.flat());
  const groups = [
    ...kept,
    ...model.partitions.filter((p) => !restorable.has(p[0])).map((p) => [p[0]]),
  ].sort((a, b) => byIndex(a[0], b[0]));
  const entries = model.partitions
    .filter((p) => restorable.has(p[0]))
    .map((p): GenerationEntry => {
      const entry = stored.get(p[0])!;
      return entry[0] === 'object' ? entry : ['empty', entry[1]];
    });
  return checkMetadataGeneration(
    [...g.slice(0, 8), entries, groups, ...g.slice(10)] as MetadataGeneration,
    model,
  );
}

/** Asserts a view belongs to this model: matching identities, model order, complete groups. */
export function checkMetadataGeneration(
  g: MetadataGeneration,
  model: ResolvedModel,
): MetadataGeneration {
  equal(g[3], model.family, 'generation family');
  let previous = -1;
  for (const entry of g[8]) {
    const i = model.partitions.findIndex((p) => p[0] === entry[1]);
    if (i <= previous) {
      throw new Error('Generation partition order.');
    }
    previous = i;
    if (entry[0] === 'object') {
      checkIdentity(entry[2][1], model, entry[1]);
    }
  }
  new RecoveryGroups(model).check(g[9]);
  return g;
}

function storedGeneration(
  model: ResolvedModel,
  head: MetadataGeneration[3 | 4 | 5 | 6 | 7][],
  entries: readonly GenerationEntry[],
  groups: string[][],
  lastDependencyGcSweepAt: number | null,
): StoredGeneration {
  if (
    entries.length !== model.partitions.length ||
    entries.some((entry, i) => entry[1] !== model.partitions[i][0])
  ) {
    throw new Error('Incomplete generation partitions.');
  }
  new RecoveryGroups(model).check(groups);
  const compatibility = (id: string) => model.compatibility.get(id)!;
  const g: StoredGeneration = [
    'generation',
    4,
    'generation-v4',
    head[0],
    head[1],
    head[2],
    head[3],
    head[4],
    entries.map((entry): StoredGenerationEntry =>
      entry[0] === 'object' ? entry : ['empty', entry[1], compatibility(entry[1])],
    ),
    groups,
    '0'.repeat(64),
    'pending',
    lastDependencyGcSweepAt,
  ];
  g[10] = metadataPartitionDecision(g);
  g[11] = recordKey(g[3], g[5], g[6], g[10]);
  for (const entry of g[8]) {
    if (entry[0] === 'object') {
      checkIdentity(entry[2][1], model, entry[1]);
    }
  }
  return validate(g, model);
}

/** A new generation with this model's complete entries, as this writer sees it. */
export function createMetadataGeneration(
  model: ResolvedModel,
  lineage: string,
  writer: string,
  decision: string,
  entries: GenerationEntry[],
  groups: string[][],
  lastDependencyGcSweepAt: number | null = null,
): MetadataGeneration {
  return projectMetadataGeneration(
    storedGeneration(
      model,
      [model.family, model.id, lineage, writer, decision],
      entries,
      groups,
      lastDependencyGcSweepAt,
    ),
    model,
  );
}

/** Stored record bytes of a complete view, with this model's compatibility keys. */
export function encodeMetadataGeneration(g: MetadataGeneration, model: ResolvedModel): Buffer {
  const stored = storedGeneration(model, [g[3], g[4], g[5], g[6], g[7]], g[8], g[9], g[12]);
  equal(stored[11], g[11], 'generation key');
  return encodeRecord(stored);
}

/** Validates a stored record and returns this reader's view of it. */
export function decodeMetadataGeneration(
  bytes: Buffer,
  model: ResolvedModel,
  expectedKey?: string,
): MetadataGeneration {
  const g = validate(decodeRecord(bytes), model);
  if (expectedKey !== undefined && g[11] !== expectedKey) {
    throw new Error('Unexpected pinned generation key.');
  }
  return projectMetadataGeneration(g, model);
}
