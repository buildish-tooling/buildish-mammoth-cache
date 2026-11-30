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

# Security Policy

## Supported Versions

Only the latest final Mammoth Cache release is supported. Security fixes are
made on the development branch and published only in a new release; earlier
releases, release lines and release candidates receive no backported fixes.
Before 1.0, a fix may require upgrading to a new minor version that includes
breaking changes. The project-wide support and disclosure policy is on the
Buildish [Security page](https://buildish.org/community/security/).

Security reports affecting published Mammoth Cache releases or current
development branches are welcome, including reports against older releases.
Include the affected release tag, such as `vX.Y.Z`, or the exact Git revision so
maintainers can check whether the latest release is affected.

## Reporting a Vulnerability

Do not open a public issue for a suspected vulnerability. Report it privately to
[security@buildish.org](mailto:security@buildish.org), including the affected
component, impact, and reproduction details where possible.

## Threat Model

The repository includes a draft threat model in
[docs/threat-model.md](docs/threat-model.md). It documents proposed security
boundaries, trust assumptions, invariants, and triage guidance. Maintainers use
it as context when assessing reports, but the security team makes the final
disposition; automated tooling must not treat the draft as project authority.

The threat model is versioned with the source. Assess a report against the
model in the affected release tag or revision, not against a later development
revision.
