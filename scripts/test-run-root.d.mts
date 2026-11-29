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

export const testRunsRoot: string;
export const testRunRootVariable: string;
export const keepTestRunVariable: string;
export const testDebugVariable: string;
export function testRunName(now?: Date): string;
export function pruneTestRuns(now?: Date, directory?: string): void;
export function prepareTestRunRoot(now?: Date): string;
