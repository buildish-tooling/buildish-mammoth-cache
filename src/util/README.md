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

# `util/`

Leaf helpers with no cache or build-tool knowledge. Nothing here may import other
`src/` directories except types; keep additions small and generic.

| File                                   | Purpose                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------- |
| [`action-input.ts`](action-input.ts)   | Parse raw action input strings: booleans, enums, lists, safe names.              |
| [`docs-links.ts`](docs-links.ts)       | URLs into the released docs of the bundled version (from `package.json`).        |
| [`fs.ts`](fs.ts)                       | `ENOENT`/replace-error predicates, absolute executable validation, file hashing. |
| [`html.ts`](html.ts)                   | `SafeHtml` brand and escaping for job summaries (HTML vs. Markdown contexts).    |
| [`paths.ts`](paths.ts)                 | Absolute-path detection and workspace-relative path normalization.               |
| [`serialization.ts`](serialization.ts) | JSON and zod parsing with readable errors.                                       |
| [`spawn.ts`](spawn.ts)                 | Allowlisted child-process environments (no CI secrets inherited).                |
| [`timestamps.ts`](timestamps.ts)       | Integer-millisecond protocol timestamps.                                         |
| [`timing.ts`](timing.ts)               | `timed()` elapsed-time logging; diagnostic only, failures swallowed.             |
