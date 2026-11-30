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
 * Distinct producer names for matrix cells, which otherwise share one `GITHUB_JOB`.
 *
 * The action metadata passes `toJSON(matrix)` and `strategy.job-total` by default. A job with
 * more than one cell gets `<job>-<values>`, with the values in sorted key order, so reordering
 * the matrix definition does not rename cells.
 */

import { createHash } from 'node:crypto';

const MAX_NAME_LENGTH = 100;

/**
 * Returns the producer name for one matrix cell, or `null` when the job has no matrix or a
 * single cell, so its name stays the job ID.
 *
 * @param job - The workflow job ID (`GITHUB_JOB`).
 * @param matrixJson - The cell's `toJSON(matrix)`; `"null"` outside a matrix.
 * @param jobTotal - The job's `strategy.job-total`.
 */
export function deriveMatrixJobName(
  job: string,
  matrixJson: string | undefined,
  jobTotal: string | undefined,
): string | null {
  if (!matrixJson || !(Number(jobTotal) > 1)) {
    return null;
  }
  let matrix: unknown;
  try {
    matrix = JSON.parse(matrixJson);
  } catch {
    return null;
  }
  if (typeof matrix !== 'object' || matrix === null || Array.isArray(matrix)) {
    return null;
  }
  const entries = Object.entries(matrix).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!entries.length) {
    return null;
  }
  const parts = entries.map(([, value]) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
          .toLowerCase()
          .replace(/[^a-z0-9.]+/g, '-')
          .replace(/^-+|-+$/g, '')
      : '',
  );
  const readable = [job, ...parts].join('-');
  // Structured values, values without usable characters and very long names get a stable hash.
  if (parts.every(Boolean) && readable.length <= MAX_NAME_LENGTH) {
    return readable;
  }
  const digest = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return `${job}-${digest.slice(0, 12)}`;
}
