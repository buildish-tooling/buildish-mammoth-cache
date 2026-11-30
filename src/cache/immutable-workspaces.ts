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
import { gradleUnitKind, WORKSPACE_ROOT_PATTERN, WORKSPACE_SURFACE_PATTERN } from './unit-surfaces';

/** Whether `name` lies in a directory that holds immutable workspaces. */
export const isWorkspaceCachePath = (name: string): boolean => WORKSPACE_SURFACE_PATTERN.test(name);
/** Returns the workspace root directory containing `name`, or `null` outside a workspace. */
export const workspaceRoot = (name: string): string | null =>
  WORKSPACE_ROOT_PATTERN.exec(name)?.[1] ?? null;
export const isTransformWorkspace = (root: string): boolean =>
  gradleUnitKind(root) === 'artifact-transform';
const partitionPath = (name: string): boolean =>
  /^caches\/(?:[^/]+\/(?:groovy-dsl|kotlin-dsl|scripts|generated-gradle-jars|transforms|dependencies-accessors|zinc-[^/]+)|transforms-[^/]+)\//u.test(
    name,
  );
/** Whether every include glob of `p` targets workspace directories (whole-unit partition). */
export const isWorkspacePartition = (p: CachePartitionDefinition): boolean =>
  p.relativeIncludeGlobs.length > 0 && p.relativeIncludeGlobs.every(partitionPath);
/** Classifies a workspace root; accessor jars vs. directories is decided by its `files`. */
export function workspaceKind(root: string, files: readonly string[] = []) {
  const kind = gradleUnitKind(root, files);
  if (kind === undefined) {
    throw new Error('Unrecognized workspace root.');
  }
  return kind;
}
