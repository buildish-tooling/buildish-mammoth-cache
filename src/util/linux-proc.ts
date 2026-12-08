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
 * Linux `/proc` primitives shared by process inspections. Callers keep their own policy for
 * unreadable or vanished processes. Primary ABI: kernel.org/doc/html/v6.17/filesystems/proc.html.
 */

import { open, opendir } from 'node:fs/promises';

export interface ProcRecordOptions {
  /** Maximum bytes to return; default 64 KiB. */
  readonly limit?: number;
  /** Return the first `limit` bytes of a longer record instead of throwing. */
  readonly truncate?: boolean;
  /** Replace invalid UTF-8 instead of throwing. */
  readonly lossy?: boolean;
}

/** Yields the process directory names (PIDs) under `proc`, one directory entry at a time. */
export async function* procPids(proc = '/proc'): AsyncGenerator<string> {
  for await (const entry of await opendir(proc)) {
    if (/^\d+$/u.test(entry.name)) {
      yield entry.name;
    }
  }
}

const READ_CHUNK = 65536;

/**
 * Reads a whole `/proc` record (they report no useful size) with a byte bound. Memory grows
 * with the record in 64 KiB chunks, not with the bound.
 */
export async function readProcRecord(
  path: string,
  { limit = 65536, truncate = false, lossy = false }: ProcRecordOptions = {},
): Promise<string> {
  const handle = await open(path, 'r'),
    chunks: Buffer[] = [];
  let length = 0;
  try {
    while (length <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK, limit + 1 - length)),
        got = await handle.read(chunk, 0, chunk.length, null);
      if (!got.bytesRead) {
        break;
      }
      chunks.push(chunk.subarray(0, got.bytesRead));
      length += got.bytesRead;
    }
    if (length > limit && !truncate) {
      throw new Error('Native process record exceeds bound.');
    }
    return new TextDecoder('utf-8', { fatal: !lossy }).decode(
      Buffer.concat(chunks, Math.min(length, limit)),
    );
  } finally {
    await handle.close();
  }
}

/** Splits a `/proc/<pid>/cmdline` record into arguments. */
export function procArguments(cmdline: string): string[] {
  const argv = cmdline.split('\0');
  if (argv[argv.length - 1] === '') {
    argv.pop();
  }
  return argv;
}
