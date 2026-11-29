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

# `config/`

Turns action inputs into a validated `NormalizedActionConfig`. Phases and the cache
engine consume only the normalized shape; nothing downstream re-parses raw strings.

## Flow

1. [`inputs.ts`](inputs.ts) reads every input declared in
   [`public-contract.ts`](public-contract.ts) once and, when `config-file` is set, overlays
   a workspace JSON/YAML file underneath the direct inputs (direct values win).
2. [`input-provenance.ts`](input-provenance.ts) records whether `read-only` came from a
   direct input or the file.
3. [`normalize.ts`](normalize.ts) applies defaults and validates the shared inputs,
   using domain validators from [`shared.ts`](shared.ts). Tool-specific normalization
   (wrapper selection, user home paths) lives in `build-tool/<tool>/config.ts`.
4. [`types.ts`](types.ts) declares the raw and normalized shapes and the enumerations
   (`JOB_MODES`, cleanup and GC modes, `CACHE_SCHEMA_VERSIONS`).

## Invariants

- **Pull-request safety floor.** On `pull_request` / `pull_request_target` events
  `read-only` defaults to `true`, and only a direct workflow input can turn it off; a
  committed config file can only make the job stricter. See the
  [threat model](../../docs/threat-model.md).
- **Config-file containment.** The file must resolve inside the real workspace after
  symlink resolution; nested `config-file` and direct-only inputs (tokens, GitHub
  context overrides) are rejected.
- **One contract.** Adding or changing an input means editing `public-contract.ts`,
  both `action.yml` files and the generated table in `docs/user/configuration.md`
  (procedure in [maintenance](../../docs/dev/maintenance.md#public-action-contract)).
  Normalizer defaults must equal the contract's `runtimeDefault`.
- **`CACHE_SCHEMA_VERSIONS`** has one entry per build tool, part of that tool's cache family
  identity; bump a tool's entry when its global cache compatibility changes so old caches are
  no longer selected.
