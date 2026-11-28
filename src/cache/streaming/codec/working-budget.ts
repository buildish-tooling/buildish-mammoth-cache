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
 * Per-operation memory accounting: the `WorkingBudget` that bounds retained names and
 * decoded records, and the directory-breadth error raised when a directory exceeds
 * `cache-max-directory-entries`.
 */

import { add } from './encoding';

export class DirectoryBreadthError extends Error {
  constructor(
    path: string,
    limit: number,
    readonly phase: string,
  ) {
    super(
      `Managed directory breadth exceeded during ${phase} at ${JSON.stringify(path || '.')} (cache-max-directory-entries=${limit}).`,
    );
  }
}

/** Error for a directory with more than `cache-max-directory-entries` children. */
export function directoryBreadthError(path: string, limit: number, phase: string): Error {
  return new DirectoryBreadthError(path, limit, phase);
}

export function decodedRecordCharge(bytes: number): number {
  return add(4096, bytes * 8);
}

// Protocol: docs/dev/cache-protocol.md#paths-and-order and #resource-accounting
/**
 * Per-operation memory budget (default 16 MiB) charged separately for retained names
 * (`retain`/`release`) and decoded records (`holdRecord`). Exceeding either fails the
 * operation; an optional `onNamePressure` scope may drop optional names first.
 */
export class WorkingBudget {
  private names = 0;
  private records = 0;
  private peak = 0;
  private releaseOptionalNames?: () => void;

  constructor(readonly limit = 16 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Invalid working budget.');
    }
  }

  retain(bytes: number): void {
    if (this.tryRetainNames(bytes)) {
      return;
    }
    this.releaseOptionalNames?.();
    if (!this.tryRetainNames(bytes)) {
      throw new Error('Active metadata/name working budget exceeded.');
    }
  }

  tryRetainNames(bytes: number): boolean {
    if (this.names + bytes > this.limit) {
      return false;
    }
    this.names += bytes;
    this.peak = Math.max(this.peak, this.retained);
    return true;
  }

  onNamePressure(release: () => void): () => void {
    if (this.releaseOptionalNames) {
      throw new Error('Optional name scope already active.');
    }
    this.releaseOptionalNames = release;
    return () => {
      if (this.releaseOptionalNames === release) {
        this.releaseOptionalNames = undefined;
      }
    };
  }

  release(bytes: number): void {
    this.names -= bytes;
    if (this.names < 0) {
      throw new Error('Invalid budget release.');
    }
  }

  holdRecord(bytes: number): () => void {
    const charge = decodedRecordCharge(bytes);
    if (this.records + charge > this.limit) {
      throw new Error('Active decoded-record working budget exceeded.');
    }
    this.records += charge;
    this.peak = Math.max(this.peak, this.retained);
    let held = true;
    return () => {
      if (held) {
        this.records -= charge;
        held = false;
      }
    };
  }

  get peakRetained(): number {
    return this.peak;
  }

  get retained(): number {
    return this.names + this.records;
  }
}
