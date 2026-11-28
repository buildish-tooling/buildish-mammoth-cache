<!--
Copyright 2026 The Buildish Authors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

# `cache/streaming/codec/`

Canonical values, schemas and identities. Everything Mammoth persists or exchanges
(local streams, handoffs, generation records, worker archives) is built from these.
Nothing here touches the filesystem.

| File                                     | Purpose                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`encoding.ts`](encoding.ts)             | Canonical `Value` encoding, bounded NDJSON records, domain-separated digests (`H`, `Digest`).                                   |
| [`schema.ts`](schema.ts)                 | Scalar and small-tuple schemas: names, digests, paths, modes, `Context`, role/access, native identity, units.                   |
| [`model.ts`](model.ts)                   | Resolved cache model: model and family ids, partition ownership, purge claims, admission scopes, invocation/writer/lineage ids. |
| [`paths.ts`](paths.ts)                   | Cache-relative path helpers (`parentPath`, `joinPath`, `baseName`), byte-order `compareName`, case-insensitive alias keys.      |
| [`native-records.ts`](native-records.ts) | Object identities, immutable cache keys, generation entries, recovery groups.                                                   |
| [`profiles.ts`](profiles.ts)             | Protocol profile names folded into the family id.                                                                               |
| [`reduction.ts`](reduction.ts)           | Ordinary-file winner selection across worker contributions.                                                                     |
| [`unit-markers.ts`](unit-markers.ts)     | Required markers that make a Gradle workspace a complete unit.                                                                  |
| [`working-budget.ts`](working-budget.ts) | `WorkingBudget` (per-operation name and decoded-record memory bound) and the directory-breadth error.                           |

## Invariants

- **One byte form per value.** Decoders re-encode and reject noncanonical bytes, so
  digests over records are stable across producers.
- **Identity is hashing.** Model, family, invocation, writer, lineage and object keys
  are `H(domain, tuple)` digests; changing a tuple field or a profile name changes the
  identity and therefore which caches are compatible. Specified in
  [model, family and key identities](../../../../docs/dev/native-base-protocol.md#model-family-and-key-identities)
  and [scalar encoding](../../../../docs/dev/cache-protocol.md#scalar-encoding).
- **Tuples, not objects.** Records are positional; field order is documented at each
  schema.
