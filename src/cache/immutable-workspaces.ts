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
 * Path recognizers for Gradle's immutable, hash-named workspaces (Groovy/Kotlin DSL script
 * caches, Kotlin accessors, artifact transforms). Each workspace root travels between jobs
 * as one complete unit rather than file by file (see
 * `docs/architecture/delta-protocol.md#complete-workspaces-and-maven-directories` and
 * `docs/architecture/gradle-cache-internals.md#artifact-transforms`).
 */
import type { CachePartitionDefinition } from './model';

// `kotlin-dsl/classpath-snapshots/` holds ordinary content-addressed files, not workspaces.
const prefix =
  /^caches\/(?:[^/]+\/(?:groovy-dsl|kotlin-dsl(?!\/classpath-snapshots(?:\/|$))|transforms)|transforms-[^/]+)(?:\/|$)/u;
export const isTransformWorkspace = (root: string): boolean =>
  /^caches\/(?:transforms-4|[^/]+\/transforms)\/[a-f0-9]{32}$/u.test(root);
const rootPattern =
  /^(caches\/(?:[^/]+\/(?:groovy-dsl\/[a-f0-9]{32}|kotlin-dsl\/(?:scripts\/[a-f0-9]{32}|ic\/[a-f0-9]{32}|accessors\/[a-f0-9]{32}(?:-PS|-VC)?))|(?:transforms-4|[^/]+\/transforms)\/[a-f0-9]{32}))(?:\/|$)/u;
/** Whether `name` lies in a directory that holds immutable workspaces. */
export const isWorkspaceCachePath = (name: string): boolean => prefix.test(name);
/** Returns the workspace root directory containing `name`, or `null` outside a workspace. */
export const workspaceRoot = (name: string): string | null => rootPattern.exec(name)?.[1] ?? null;
const partitionPath = (name: string): boolean =>
  /^caches\/(?:[^/]+\/(?:groovy-dsl|kotlin-dsl|scripts|generated-gradle-jars|transforms)|transforms-[^/]+)\//u.test(
    name,
  );
/** Whether every include glob of `p` targets workspace directories (whole-unit partition). */
export const isWorkspacePartition = (p: CachePartitionDefinition): boolean =>
  p.relativeIncludeGlobs.length > 0 && p.relativeIncludeGlobs.every(partitionPath);
/** Classifies a workspace root; accessor jars vs. directories is decided by its `files`. */
export function workspaceKind(root: string, files: readonly string[] = []) {
  if (isTransformWorkspace(root)) {
    return 'artifact-transform' as const;
  }
  if (root.includes('/groovy-dsl/')) {
    return 'groovy' as const;
  }
  if (root.includes('/kotlin-dsl/scripts/')) {
    return 'kotlin-script' as const;
  }
  if (root.includes('/kotlin-dsl/ic/')) {
    return 'kotlin-incremental-compilation' as const;
  }
  if (root.endsWith('-PS')) {
    return 'kotlin-plugin-spec-accessors' as const;
  }
  if (root.endsWith('-VC')) {
    return 'kotlin-version-catalog-accessors' as const;
  }
  return files.some((p) => p === root + '/classes.jar' || p === root + '/sources.jar')
    ? ('kotlin-accessor-jars' as const)
    : ('kotlin-accessor-directories' as const);
}
