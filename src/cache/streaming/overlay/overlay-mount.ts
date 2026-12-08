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

/** `OverlayMountDriver`: mount, inspect and unmount through `/usr/bin` tools, optionally via `sudo -n`. */

import { execFile } from 'node:child_process';
import { opendir, readFile, readlink } from 'node:fs/promises';
import { release } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isAccessDeniedError } from '../../../util/fs';
import { procArguments, procPids, readProcRecord } from '../../../util/linux-proc';

export interface OverlayMountPaths {
  readonly target: string;
  readonly lower: string;
  readonly upper: string;
  readonly work: string;
}

export interface OverlayMountInfo {
  readonly namespace: string;
  readonly id: string;
  readonly filesystem: string;
  readonly root: string;
  readonly options: readonly string[];
}

export interface OverlayMountDriver {
  inspect(target: string, backingRoot?: string): Promise<OverlayMountInfo | null>;
  mount(paths: OverlayMountPaths): Promise<void>;
  unmount(target: string): Promise<void>;
  claimPrivateWork?(directory: string, uid: number): Promise<void>;
}

export interface OverlayMountOptions {
  /** Receives diagnostics for unmounts that only succeeded after retrying a busy target. */
  readonly warn?: (message: string) => void;
  /** How long to retry a busy unmount after the first attempt; default 60 s. */
  readonly busyRetryMs?: number;
}

/** Busy unmounts back off from 250 ms to 2 s pauses until 60 s after the first attempt. */
export const BUSY_RETRY = { budgetMs: 60000, initialDelayMs: 250, maxDelayMs: 2000 };
const MAX_REPORTED_HOLDERS = 10;
const MAX_REPORTED_PATHS = 3;
// A JVM's maps can exceed 64 KiB; open jars also show up as fds, so a truncated tail is acceptable.
const MAPS_READ = { limit: 1 << 20, truncate: true, lossy: true } as const;
const COMMAND_READ = { limit: 4096, truncate: true, lossy: true } as const;
const MAX_REPORTED_COMMAND = 300;

const exec = promisify(execFile);
const unescapeMountPath = (value: string) =>
  value.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

/** Mount in the calling runner's namespace so subsequent action steps see it. */
export function linuxOverlayMount(
  useHostedSudo = false,
  options: OverlayMountOptions = {},
): OverlayMountDriver | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }
  async function command(name: 'mount' | 'umount' | 'chown', args: string[]) {
    const executable = '/usr/bin/' + name;
    await exec(
      useHostedSudo ? '/usr/bin/sudo' : executable,
      useHostedSudo ? ['-n', '--', executable, ...args] : args,
      // isBusy matches util-linux's untranslated message; sudo keeps LC_ALL by default.
      { timeout: 15000, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' } },
    );
  }
  return {
    async inspect(target, backingRoot) {
      const [namespace, mounts] = await Promise.all([
        readlink('/proc/self/ns/mnt'),
        readFile('/proc/self/mountinfo', 'utf8'),
      ]);
      let result: OverlayMountInfo | null = null;
      for (const line of mounts.split('\n')) {
        const [head, tail] = line.split(' - ', 2);
        const fields = head.split(' ');
        if (fields.length < 6) {
          continue;
        }
        const mountpoint = unescapeMountPath(fields[4]);
        if (
          mountpoint.startsWith(target + '/') ||
          (backingRoot && (mountpoint === backingRoot || mountpoint.startsWith(backingRoot + '/')))
        ) {
          throw new Error('Unexpected mount beneath OverlayFS state: ' + mountpoint);
        }
        if (mountpoint === target) {
          if (result || !tail) {
            throw new Error('Ambiguous OverlayFS mountpoint: ' + target);
          }
          const [filesystem, , options] = tail.split(' ');
          result = {
            namespace,
            id: fields[0],
            filesystem,
            root: unescapeMountPath(fields[3]),
            options: [...fields[5].split(','), ...options.split(',')].map(unescapeMountPath),
          };
        }
      }
      return result;
    },
    async mount({ target, lower, upper, work }) {
      if (
        [lower, upper, work, target].some(
          (value) => /[,:\\]/u.test(value) || [...value].some((character) => character < ' '),
        )
      ) {
        throw new Error('Unsupported OverlayFS mount path.');
      }
      // userxattr uses user.overlay.* so the same layout works in a rootless test namespace.
      // index=off disables hard-link preservation. Worker capture requires single-link files.
      // metacopy=off makes copied-up files carry their bytes in upper for worker packaging.
      // redirect_dir=nofollow keeps an upper path from referring to a renamed lower subtree.
      // uuid=off avoids storing an overlay UUID in upper. Post uses the namespace and mount ID.
      // nosuid,nodev disable privilege elevation and device access through the merged cache.
      // Linux 7.0 added the explicit fsync=auto spelling. Older kernels use their default.
      const fsync = Number(release().split('.')[0]) >= 7 ? ',fsync=auto' : '';
      await command('mount', [
        '--internal-only',
        '-t',
        'overlay',
        '-o',
        `lowerdir=${lower},upperdir=${upper},workdir=${work},userxattr,index=off,metacopy=off,redirect_dir=nofollow,uuid=off,nosuid,nodev${fsync}`,
        '--',
        'overlay',
        target,
      ]);
    },
    unmount: (target) =>
      unmountWithRetry(() => command('umount', ['--', target]), target, options.warn, {
        budgetMs: options.busyRetryMs,
      }),
    claimPrivateWork: useHostedSudo
      ? (directory, uid) => command('chown', ['--no-dereference', '--', String(uid), directory])
      : undefined,
  };
}

interface UnmountRetryOptions {
  readonly budgetMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<unknown>;
  readonly holders?: (target: string) => Promise<string>;
}

const isBusy = (error: unknown) =>
  // util-linux (current and older wording) and plain strerror(EBUSY), e.g. BusyBox.
  /\b(?:target|device) is busy\b|\bDevice or resource busy\b/u.test(
    String((error as { stderr?: unknown }).stderr ?? '') + String((error as Error).message ?? ''),
  );

/**
 * A consumer stopped by quiescence can leave short-lived descendants (e.g. a Kotlin compile
 * daemon) holding files under the target, so retry a busy unmount for a bounded time and
 * report which processes held it at the first and the last busy attempt.
 */
export async function unmountWithRetry(
  unmount: () => Promise<void>,
  target: string,
  warn?: (message: string) => void,
  {
    budgetMs = BUSY_RETRY.budgetMs,
    initialDelayMs = BUSY_RETRY.initialDelayMs,
    maxDelayMs = BUSY_RETRY.maxDelayMs,
    now = () => performance.now(),
    wait = sleep,
    holders = describeMountHolders,
  }: UnmountRetryOptions = {},
): Promise<void> {
  const started = now(),
    elapsed = () => ((now() - started) / 1000).toFixed(1),
    inspect = () =>
      holders(target).catch(
        (inspection: unknown) =>
          'process inspection failed: ' +
          (inspection instanceof Error ? inspection.message : String(inspection)),
      );
  // The first scan runs while retrying, so a slow scan does not use up the attempts.
  let firstHolders: Promise<string> | undefined;
  let delay = initialDelayMs;
  for (let attempt = 1; ; attempt++) {
    try {
      await unmount();
    } catch (error) {
      if (!isBusy(error)) {
        if (firstHolders === undefined) {
          throw error;
        }
        throw new Error(
          `${error instanceof Error ? error.message.trimEnd() : String(error)}\n` +
            `${target} was busy for ${attempt - 1} unmount attempts over ${elapsed()}s; ` +
            `processes using it at the first attempt: ${await firstHolders}`,
          { cause: error },
        );
      }
      firstHolders ??= inspect();
      const remaining = budgetMs - (now() - started);
      if (remaining <= 0) {
        const current = await (attempt === 1 ? firstHolders : inspect());
        throw new Error(
          `${error instanceof Error ? error.message.trimEnd() : String(error)}\n` +
            `${target} still busy after ${attempt} unmount attempts over ${elapsed()}s.\n` +
            `Processes using ${target}: ${current}`,
          { cause: error },
        );
      }
      await wait(Math.min(delay, remaining));
      delay = Math.min(delay * 2, maxDelayMs);
      continue;
    }
    if (attempt > 1) {
      warn?.(
        `Unmounted ${target} after ${attempt} attempts over ${elapsed()}s; ` +
          `processes using it at the first attempt: ${await firstHolders}`,
      );
    }
    return;
  }
}

/** Best-effort `/proc` scan for processes whose cwd, root, executable, open files or mappings are under target. */
export async function describeMountHolders(target: string, proc = '/proc'): Promise<string> {
  const under = (value: string) => {
    const file = value.replace(/ \(deleted\)$/u, '');
    return file === target || file.startsWith(target + '/') ? file : undefined;
  };
  const found: [number, string][] = [];
  let unreadable = 0;
  for await (const pid of procPids(proc)) {
    const base = proc + '/' + pid;
    const paths = new Set<string>();
    let denied = false;
    const link = async (kind: string, file: string) => {
      try {
        const hit = under(await readlink(file));
        if (hit) {
          paths.add(kind + ' ' + hit);
        }
      } catch (error) {
        denied ||= isAccessDeniedError(error);
      }
    };
    await Promise.all(['cwd', 'root', 'exe'].map((kind) => link(kind, base + '/' + kind)));
    try {
      for await (const fd of await opendir(base + '/fd')) {
        await link('fd', base + '/fd/' + fd.name);
      }
    } catch (error) {
      denied ||= isAccessDeniedError(error);
    }
    try {
      const maps = await readProcRecord(base + '/maps', MAPS_READ);
      // A complete record ends with a newline; the last element is empty or a truncated line.
      for (const line of maps.split('\n').slice(0, -1)) {
        // address perms offset dev inode, then padding before the (optional) pathname.
        const file = /^(?:\S+ ){4}\S+ +(\S.*)$/u.exec(line)?.[1];
        const hit = file && under(file);
        if (hit) {
          paths.add('map ' + hit);
        }
      }
    } catch (error) {
      denied ||= isAccessDeniedError(error);
    }
    if (paths.size === 0) {
      unreadable += denied ? 1 : 0;
      continue;
    }
    let command = '?';
    try {
      command = procArguments(await readProcRecord(base + '/cmdline', COMMAND_READ)).join(' ');
    } catch {
      // The process may have exited mid-scan; its paths are still evidence.
    }
    if (command.length > MAX_REPORTED_COMMAND) {
      command = command.slice(0, MAX_REPORTED_COMMAND) + '...';
    }
    const listed = [...paths].sort();
    found.push([
      Number(pid),
      `pid ${pid} [${command}]: ${listed.slice(0, MAX_REPORTED_PATHS).join(', ')}` +
        (listed.length > MAX_REPORTED_PATHS
          ? ` (+${listed.length - MAX_REPORTED_PATHS} more)`
          : ''),
    ]);
  }
  found.sort(([a], [b]) => a - b);
  const report = found.length
    ? found
        .slice(0, MAX_REPORTED_HOLDERS)
        .map(([, line]) => line)
        .join('; ') +
      (found.length > MAX_REPORTED_HOLDERS
        ? `; +${found.length - MAX_REPORTED_HOLDERS} more processes`
        : '')
    : 'none found';
  return unreadable ? `${report} (${unreadable} processes not inspectable)` : report;
}
