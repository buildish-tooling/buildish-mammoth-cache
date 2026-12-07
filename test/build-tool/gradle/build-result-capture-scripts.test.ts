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

import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import * as buildResults from '../../../src/build-tool/gradle/build-results';
import {
  INIT_SCRIPT_FILE_NAME,
  OPERATIONAL_CAPTURE_FILE,
  SERVICE_PLUGIN_FILE_NAME,
  createInitScriptContents,
  createOperationalCaptureContents,
  createServicePluginContents,
  toGroovySingleQuotedString,
  validateCaptureRootPath,
} from '../../../src/build-tool/gradle/build-result-capture-scripts';

describe('Gradle build-result capture script boundary', () => {
  it('preserves the build-results facade for path-embedding controls', () => {
    expect(buildResults.toGroovySingleQuotedString).toBe(toGroovySingleQuotedString);
    expect(buildResults.validateCaptureRootPath).toBe(validateCaptureRootPath);
  });

  it('generates paired scripts with the same safely encoded capture root', () => {
    const captureRoot = "/runner's-temp/.buildish-mammoth-cache";
    const captureRootLiteral = "'/runner\\'s-temp/.buildish-mammoth-cache'";

    const initScript = createInitScriptContents(captureRoot);
    const servicePlugin = createServicePluginContents(captureRoot);

    expect(initScript).toContain(`apply from: '${SERVICE_PLUGIN_FILE_NAME}'`);
    expect(initScript).toContain(`def captureRootDir = ${captureRootLiteral}`);
    expect(servicePlugin).toContain(`def captureRootDir = ${captureRootLiteral}`);
  });

  it.each(['$', '`', '\n', '\r', '\0'])(
    'rejects %j before generating executable Groovy',
    (value) => {
      const captureRoot = `/runner/${value}/.buildish-mammoth-cache`;

      expect(() => createInitScriptContents(captureRoot)).toThrow(/not permitted/iu);
      expect(() => createServicePluginContents(captureRoot)).toThrow(/not permitted/iu);
    },
  );

  it('generates disabled scripts without embedding an environment path', () => {
    expect(createInitScriptContents(null)).toContain('def captureRootDir = null');
    expect(createServicePluginContents(null)).toContain('def captureRootDir = null');
  });
});

it('registers operational locations before summary/Test/parent/version filters without enabling legacy capture', () => {
  const script = createInitScriptContents('/reports', true),
    start = script.indexOf('def operationalDirectory');
  // Every build registers its installation, even builds that the filters below skip.
  for (const filter of [
    'def skipEnvKey',
    'GradleVersion.current().baseVersion',
    'TestBuildResultCapture.suppress',
    'gradle.getParent()',
  ]) {
    expect(script.indexOf(filter)).toBeGreaterThan(start);
  }
  // Registration runs before the version gate, so it may use only core APIs.
  expect(script).not.toContain('JsonGenerator');
  // FileChannel.write may write partially.
  expect(script).toContain('while (buffer.hasRemaining()) {\n');
  // Probing the record before writing it would invalidate the next configuration cache entry.
  const registration = script.slice(start, script.indexOf('} catch (Exception failure)'));
  expect(registration).not.toMatch(/Files\.(exists|isSymbolicLink|size|readAllBytes)\(/);
  // A record under its final name is always complete.
  expect(registration).toContain('StandardCopyOption.ATOMIC_MOVE');
  // The consumer matches installations by these canonical paths.
  expect(script).toContain('gradle.gradleHomeDir.canonicalPath');
  expect(script).toContain('gradle.gradleUserHomeDir.canonicalPath');
  expect(script).toContain('System.getProperty("java.home")');
  expect(createInitScriptContents('/reports')).not.toContain('def operationalDirectory');
  expect(() =>
    createOperationalCaptureContents({ invocation: 'bad', directory: '/cache' }),
  ).toThrow('invocation');
  expect(() =>
    createOperationalCaptureContents({ invocation: 'a'.repeat(64), directory: '/ca\nche' }),
  ).toThrow(/not permitted/iu);
});

it('keeps per-invocation operational values out of the init script text', async () => {
  // Gradle keys compiled init scripts by their text; per-job text would make every job capture
  // new groovy-dsl and jars-9 entries.
  const install = async (invocation: string, layered: boolean) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'gradle-operational-capture-'));
    await buildResults.installGradleBuildResultCapture(
      home,
      { tempDirectory: '/runner-temp' },
      { invocation, directory: `/cache/.mammoth/v1/${invocation}/registrations`, layered },
    );
    return home;
  };
  const first = await install('a'.repeat(64), false),
    second = await install('b'.repeat(64), true),
    script = async (home: string) => readFile(path.join(home, 'init.d', INIT_SCRIPT_FILE_NAME));

  expect(await script(first)).toEqual(await script(second));
  expect((await script(first)).toString()).not.toContain('a'.repeat(64));
  expect(await readFile(path.join(second, 'init.d', OPERATIONAL_CAPTURE_FILE), 'utf8')).toBe(
    `${'b'.repeat(64)}\nlayered\n/cache/.mammoth/v1/${'b'.repeat(64)}/registrations\n`,
  );

  expect(await buildResults.cleanupGradleBuildResultCapture(second)).toEqual([]);
  expect(await readdir(path.join(second, 'init.d'))).toEqual([]);
});
