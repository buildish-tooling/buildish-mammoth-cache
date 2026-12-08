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

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  describeMountHolders,
  linuxOverlayMount,
  unmountWithRetry,
} from '../../../../src/cache/streaming/overlay/overlay-mount';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

const busy = () =>
  Object.assign(
    new Error(
      'Command failed: /usr/bin/umount -- /home/u/.gradle\numount: /home/u/.gradle: target is busy.\n',
    ),
    {
      stderr: 'umount: /home/u/.gradle: target is busy.\n',
    },
  );

const temporary: string[] = [];
afterEach(async () => {
  execFile.mockReset();
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A clock that only advances while the retry loop waits. */
function fakeClock() {
  let time = 0;
  const wait = vi.fn(async (ms: number) => {
    time += ms;
  });
  return { now: () => time, wait };
}

it('retries a busy unmount and warns with the first holders once it succeeds', async () => {
  const unmount = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(busy())
      .mockRejectedValueOnce(busy())
      .mockResolvedValue(undefined),
    clock = fakeClock(),
    holders = vi.fn().mockResolvedValueOnce('pid 7 [kotlin-daemon]').mockResolvedValue('none'),
    warn = vi.fn();
  await unmountWithRetry(unmount, '/home/u/.gradle', warn, { ...clock, holders });
  expect(unmount).toHaveBeenCalledTimes(3);
  expect(clock.wait.mock.calls).toEqual([[250], [500]]);
  expect(holders).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toMatch(/after 3 attempts over 0\.8s.*pid 7 \[kotlin-daemon\]/u);
});

it('backs off to 2 s pauses and gives up one minute after the first attempt', async () => {
  const unmount = vi.fn(async () => {
      throw busy();
    }),
    clock = fakeClock(),
    holders = vi
      .fn()
      .mockResolvedValueOnce('pid 9 [first]')
      .mockResolvedValue('pid 9 [java KotlinCompileDaemon]: fd /home/u/.gradle/caches/x.jar'),
    warn = vi.fn();
  const failure = unmountWithRetry(unmount, '/home/u/.gradle', warn, { ...clock, holders });
  await expect(failure).rejects.toThrow(
    /target is busy[\s\S]*still busy after 34 unmount attempts over 60\.0s[\s\S]*pid 9 \[java KotlinCompileDaemon\]/u,
  );
  const waits = clock.wait.mock.calls.map(([ms]) => ms);
  // 250 + 500 + 1000 + 29 * 2000 = 59750, then the remaining 250 ms.
  expect(waits).toEqual([250, 500, 1000, ...Array<number>(29).fill(2000), 250]);
  expect(Math.max(...waits)).toBe(2000);
  expect(unmount).toHaveBeenCalledTimes(34);
  // Scan only for the first and the final busy attempt, not on every retry.
  expect(holders).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it('keeps retrying while the first holder scan is still running', async () => {
  let finishScan!: (report: string) => void;
  const scan = new Promise<string>((resolve) => (finishScan = resolve)),
    clock = fakeClock(),
    warn = vi.fn();
  const unmount = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(busy())
    .mockRejectedValueOnce(busy())
    .mockImplementationOnce(async () => finishScan('pid 7 [slow scan]'));
  await unmountWithRetry(unmount, '/home/u/.gradle', warn, {
    ...clock,
    budgetMs: 1000,
    holders: () => scan,
  });
  expect(clock.wait.mock.calls).toEqual([[250], [500]]);
  expect(warn.mock.calls[0][0]).toMatch(/after 3 attempts.*pid 7 \[slow scan\]/u);
});

it('retries the plain strerror busy message', async () => {
  const unmount = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(
      new Error("umount: can't unmount /home/u/.gradle: Device or resource busy"),
    )
    .mockResolvedValue(undefined);
  await unmountWithRetry(unmount, '/home/u/.gradle', undefined, {
    ...fakeClock(),
    holders: async () => 'none found',
  });
  expect(unmount).toHaveBeenCalledTimes(2);
});

it('does not retry other unmount failures', async () => {
  const unmount = vi.fn(async () => {
      throw new Error('umount: /home/u/.gradle: not mounted.');
    }),
    holders = vi.fn();
  await expect(
    unmountWithRetry(unmount, '/home/u/.gradle', undefined, { ...fakeClock(), holders }),
  ).rejects.toThrow('not mounted');
  expect(unmount).toHaveBeenCalledTimes(1);
  expect(holders).not.toHaveBeenCalled();
});

it('keeps the busy history when a later attempt fails differently', async () => {
  const unmount = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(busy())
    .mockRejectedValueOnce(new Error('Command failed: umount timed out'));
  await expect(
    unmountWithRetry(unmount, '/home/u/.gradle', undefined, {
      ...fakeClock(),
      holders: async () => 'pid 7 [kotlin-daemon]',
    }),
  ).rejects.toThrow(
    /umount timed out\n\/home\/u\/\.gradle was busy for 1 unmount attempts over 0\.3s; .*pid 7 \[kotlin-daemon\]/u,
  );
});

it('runs umount in the C locale with the configured retry budget', async () => {
  execFile.mockImplementation(
    (_file: string, _args: string[], _options: object, callback: (error: Error) => void) =>
      callback(busy()),
  );
  const driver = linuxOverlayMount(true, { busyRetryMs: 0 })!;
  await expect(driver.unmount('/nonexistent/.gradle')).rejects.toThrow(
    /still busy after 1 unmount attempts/u,
  );
  expect(execFile).toHaveBeenCalledTimes(1);
  const [file, args, options] = execFile.mock.calls[0] as [
    string,
    string[],
    { env: NodeJS.ProcessEnv },
  ];
  expect([file, ...args]).toEqual([
    '/usr/bin/sudo',
    '-n',
    '--',
    '/usr/bin/umount',
    '--',
    '/nonexistent/.gradle',
  ]);
  expect(options.env.LC_ALL).toBe('C');
});

it('still fails with the busy error when holder inspection fails', async () => {
  await expect(
    unmountWithRetry(
      async () => {
        throw busy();
      },
      '/home/u/.gradle',
      undefined,
      {
        budgetMs: 0,
        holders: async () => {
          throw new Error('EPERM');
        },
      },
    ),
  ).rejects.toThrow(/still busy after 1 unmount attempts[\s\S]*process inspection failed: EPERM/u);
});

it('finds processes whose cwd, open files or mappings are under the target', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'overlay-holders-'));
  temporary.push(root);
  const proc = path.join(root, 'proc'),
    target = path.join(root, 'home', '.gradle'),
    elsewhere = path.join(root, 'home', '.gradle-other');
  const process = async (
    pid: string,
    links: Record<string, string>,
    fds: string[],
    maps: string[],
    cmdline: string,
  ) => {
    const base = path.join(proc, pid);
    await mkdir(path.join(base, 'fd'), { recursive: true });
    for (const [name, value] of Object.entries(links)) {
      await symlink(value, path.join(base, name));
    }
    await Promise.all(fds.map((value, i) => symlink(value, path.join(base, 'fd', String(i)))));
    await writeFile(
      path.join(base, 'maps'),
      maps.map((file) => `7f00-7f01 r--p 00000000 00:2a 42  ${file}\n`).join(''),
    );
    await writeFile(path.join(base, 'cmdline'), cmdline.split(' ').join('\0') + '\0');
  };
  await process(
    '101',
    { cwd: '/', root: '/', exe: '/usr/bin/java' },
    ['/dev/null', target + '/caches/a.jar', target + '/caches/b.jar (deleted)'],
    [target + '/caches/a.jar', '/usr/lib/libc.so.6'],
    'java -cp x org.jetbrains.kotlin.daemon.KotlinCompileDaemon',
  );
  await process(
    '102',
    { cwd: target, root: '/', exe: '/usr/bin/bash' },
    [],
    [target + '/caches/two  spaces.jar'],
    'bash',
  );
  await process(
    '103',
    { cwd: elsewhere, root: '/', exe: '/usr/bin/sleep' },
    [elsewhere + '/f'],
    [],
    'sleep 1',
  );
  await mkdir(path.join(proc, 'self'));
  // A maps record over the 1 MiB read limit, cut exactly after the target inside a sibling path.
  const prefix = '7f00-7f01 r--p 00000000 00:2a 42  ';
  const filler = (1 << 20) - Buffer.byteLength(prefix + target);
  await process('104', { cwd: '/', root: '/', exe: '/usr/bin/java' }, [], [], 'java');
  await writeFile(
    path.join(proc, '104', 'maps'),
    'x'.repeat(filler - 1) + '\n' + prefix + elsewhere + '/x.so\n',
  );

  const report = await describeMountHolders(target, proc);
  expect(report).toContain(
    'pid 101 [java -cp x org.jetbrains.kotlin.daemon.KotlinCompileDaemon]: ' +
      `fd ${target}/caches/a.jar, fd ${target}/caches/b.jar, map ${target}/caches/a.jar`,
  );
  expect(report).toContain(`pid 102 [bash]: cwd ${target}, map ${target}/caches/two  spaces.jar`);
  expect(report).not.toContain('pid 103');
  expect(report).not.toContain('pid 104');
  expect(await describeMountHolders(path.join(root, 'nothing'), proc)).toBe('none found');
});
