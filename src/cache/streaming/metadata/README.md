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

# `cache/streaming/metadata/`

The base cache: immutable per-partition objects plus a generation record that names
them. Restore selects and extracts a generation; publication saves new objects and then
a new generation
([native base protocol](../../../../docs/dev/native-base-protocol.md)).

| File                                                               | Purpose                                                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| [`metadata-base-records.ts`](metadata-base-records.ts)             | Object descriptor and generation record schemas, partition-decision digest. |
| [`partition-metadata.ts`](partition-metadata.ts)                   | Native metadata summaries and pinned summaries carried in the handoff.      |
| [`metadata-base-restore.ts`](metadata-base-restore.ts)             | Generation selection, record reading, object extraction ownership.          |
| [`metadata-base-source.ts`](metadata-base-source.ts)               | Extracted object layout checks and `DiscoveredMetadataBase`.                |
| [`base-layout.ts`](base-layout.ts)                                 | Paths and admission checks inside an extracted object.                      |
| [`base-move-boundaries.ts`](base-move-boundaries.ts)               | Where restored directories can move intact versus merge per entry.          |
| [`metadata-snapshot.ts`](metadata-snapshot.ts)                     | Private single-writer partition snapshots.                                  |
| [`metadata-install-context.ts`](metadata-install-context.ts)       | Member selectors and readers feeding the installer.                         |
| [`metadata-publication-source.ts`](metadata-publication-source.ts) | Staged per-partition and full-set publication sources.                      |
| [`metadata-publication.ts`](metadata-publication.ts)               | `publishMetadataBase`: save objects, then the generation record.            |

## Invariants

- **Generation last.** Objects are saved before the generation record that references
  them; a reader never sees a generation with missing objects unless the provider
  evicted them, in which case the affected recovery group restores cold.
- **Summaries, not catalogues.** Objects carry no per-file list or content hashes;
  `PartitionMetadata` summaries compare trees by native metadata.
- **Abandon, don't fail.** An unavailable or unconfirmed save yields `abandoned` with a
  warning; the build result is not affected.
