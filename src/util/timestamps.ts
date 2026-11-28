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

/** Timestamp normalization for protocol records. */

/** Portable protocol timestamps use integer milliseconds; native stability checks must not. */
export function canonicalTimestampMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('Timestamp must be finite and nonnegative.');
  }
  return Math.trunc(value);
}
