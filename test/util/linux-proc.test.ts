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

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { procArguments, procPids, readProcRecord } from '../../src/util/linux-proc';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratch() {
  const dir = await mkdtemp(path.join(tmpdir(), 'linux-proc-'));
  temporary.push(dir);
  return dir;
}

it('lists only numeric process entries', async () => {
  const proc = await scratch();
  await Promise.all(['1', '42', 'self', 'sys', '7a'].map((name) => mkdir(path.join(proc, name))));
  const pids: string[] = [];
  for await (const pid of procPids(proc)) {
    pids.push(pid);
  }
  expect(pids.sort()).toEqual(['1', '42']);
});

it('bounds record reads and decodes strictly unless asked otherwise', async () => {
  const dir = await scratch(),
    record = path.join(dir, 'record'),
    invalid = path.join(dir, 'invalid');
  await writeFile(record, 'abcdef');
  await writeFile(invalid, Buffer.from([0x61, 0xff, 0x62]));
  expect(await readProcRecord(record, { limit: 6 })).toBe('abcdef');
  await expect(readProcRecord(record, { limit: 5 })).rejects.toThrow('exceeds bound');
  expect(await readProcRecord(record, { limit: 4, truncate: true })).toBe('abcd');
  await expect(readProcRecord(invalid)).rejects.toThrow();
  expect(await readProcRecord(invalid, { lossy: true })).toBe('a�b');
});

it('reads records larger than one 64 KiB chunk', async () => {
  const dir = await scratch(),
    record = path.join(dir, 'large'),
    content = 'abcdefgh'.repeat(20000);
  await writeFile(record, content);
  expect(await readProcRecord(record, { limit: 1 << 20 })).toBe(content);
  expect(await readProcRecord(record, { limit: 100000, truncate: true })).toBe(
    content.slice(0, 100000),
  );
  await expect(readProcRecord(record, { limit: content.length - 1 })).rejects.toThrow(
    'exceeds bound',
  );
});

it('splits cmdline records', () => {
  expect(procArguments('java\0-cp\0a b\0Main\0')).toEqual(['java', '-cp', 'a b', 'Main']);
  expect(procArguments('')).toEqual([]);
});
