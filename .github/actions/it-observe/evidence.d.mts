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

/** Generation evidence: the record key and its stored entries. */
export interface GenerationEvidence {
  readonly key: string;
  readonly entries: readonly (readonly unknown[])[];
}

export function verifyChanged(
  initial: GenerationEvidence,
  published: GenerationEvidence,
  reader: GenerationEvidence,
  partition: string,
): void;

export function completion(
  home: string,
  expected: string | readonly string[],
  prepare: unknown,
  inspectBase?: boolean,
  identity?: unknown,
): Promise<{ outcome: string; receipt?: { id: number; name: string }; key?: string }>;
