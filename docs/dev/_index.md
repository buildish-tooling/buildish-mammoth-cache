---
title: Developer Guide
weight: 30
description: Architecture, portability, and release information for contributors to Buildish Mammoth Cache for Gradle and Maven.
---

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

This unreleased development guide is for contributors and maintainers of
Buildish Mammoth Cache. Start with [Contributing](contributing/) for local setup
and the full validation gate.

- [Architecture](../architecture/) explains the cache model, key design, and
  delta protocol.
- [Streaming cache protocol](cache-protocol/) specifies the implemented development
  wire contract, parser states, integrity rules and implementation reference requirements.
- [Native base and generation protocol](native-base-protocol/) defines tree/envelope
  schemas, immutable references, recovery groups and cache-key derivation.
- [Local cache lifecycle protocol](cache-lifecycle-protocol/) defines persisted state,
  mutation intents, snapshot lifetimes, same-operation cleanup and interrupted-owner rejection.
- [Protocol conformance vectors](cache-protocol-vectors/) fix canonical bytes,
  digest answers, raw PAX cases and ordered three-producer conflict outcomes.
- [CI provider portability](portability/) records the boundaries for possible
  providers beyond GitHub Actions.
- [Additional build tools](build-tools/) assesses possible adapters beyond
  Gradle and Maven.
- [Maintenance](maintenance/) covers dependency, workflow, and generated-output
  upkeep.
- [Build-tool cache review](build-tool-cache-review/) explains how to classify new
  Gradle and Maven cache layouts that Mammoth omits.
- [Release legal policy](release-legal/) defines the accepted initial dependency-license
  and attribution gates for candidate releases.

Nothing under this development route is release documentation.
