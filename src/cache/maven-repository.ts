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
 * Maven local-repository files that record resolver state rather than artifacts. They are
 * never cached (see `docs/architecture/maven-cache-internals.md#excluded-check-state-and-locks`).
 */

export const MAVEN_TRANSIENT_CACHE_EXCLUDE_GLOBS: readonly string[] = [
  '**/*.lastUpdated',
  '**/resolver-status.properties',
  '**/*.lock',
];
/** Basename-level equivalent of {@link MAVEN_TRANSIENT_CACHE_EXCLUDE_GLOBS}. */
export function isMavenTransientFile(name: string): boolean {
  return (
    name.endsWith('.lastUpdated') || name.endsWith('.lock') || name === 'resolver-status.properties'
  );
}
