#!/usr/bin/env node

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

// CI-only provisioning into the disposable runner temp directory.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';

const version = '3.10.2';
const sha512 =
  '57d2db6b37e7582119137ade544557bba741b29e62109ef81539a2bdfd6d0e641fdd5d8edb014af1816d0510deac6fac8f347433b3a1aa36316ba85aa77b8119';
// Apache's download CDN instead of Maven Central (avoids its HTTP 429 rate limits). The CDN only
// serves the current release; the archive keeps every release once a newer one replaces it.
const urls = [
  `https://dlcdn.apache.org/maven/maven-3/${version}/binaries/apache-maven-${version}-bin.tar.gz`,
  `https://archive.apache.org/dist/maven/maven-3/${version}/binaries/apache-maven-${version}-bin.tar.gz`,
];
const root = path.join(process.env.RUNNER_TEMP, 'mammoth-maven-tool');
await mkdir(root, { recursive: true });
let bytes;
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    let response = await globalThis.fetch(urls[0], {
      signal: globalThis.AbortSignal.timeout(60_000),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      response = await globalThis.fetch(urls[1], {
        signal: globalThis.AbortSignal.timeout(60_000),
      });
    }
    if (!response.ok) {
      const headers = Object.fromEntries(
        [
          'server',
          'content-type',
          'age',
          'cache-control',
          'via',
          'x-cache',
          'cf-cache-status',
          'cf-ray',
          'x-request-id',
        ]
          .map((name) => [name, response.headers.get(name)])
          .filter(([, value]) => value !== null),
      );
      process.stderr.write(
        `Maven HTTP failure: ${JSON.stringify({ attempt, status: response.status, url: response.url, headers })}\n`,
      );
      const reader = response.body?.getReader();
      try {
        const chunk = await reader?.read();
        const excerpt = new globalThis.TextDecoder().decode(chunk?.value?.subarray(0, 1024));
        process.stderr.write(
          `Maven response body (up to 1024 bytes): ${JSON.stringify(excerpt)}\n`,
        );
      } catch (error) {
        process.stderr.write(`Maven response body unavailable: ${error}\n`);
      } finally {
        await reader?.cancel().catch(() => undefined);
      }
    }
    assert(response.ok, `Maven download failed: ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    break;
  } catch (error) {
    if (attempt === 3) throw error;
    process.stderr.write(`Maven download attempt ${attempt} failed: ${error}. Retrying in 2s.\n`);
    await setTimeout(2_000);
  }
}
assert.equal(createHash('sha512').update(bytes).digest('hex'), sha512);
const archive = path.join(root, 'maven.tar.gz');
await writeFile(archive, bytes);
execFileSync('tar', ['-xzf', 'maven.tar.gz'], { cwd: root, stdio: 'inherit' });
await appendFile(process.env.GITHUB_PATH, path.join(root, `apache-maven-${version}`, 'bin') + '\n');
