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

/** Walks the live managed root once and yields the rows that build the current-tree index. */

import type { Value } from '../codec/encoding';
import type { NativeIdentity } from '../native/native';
import { walkNative, type WalkOptions, type WalkWork } from '../native/native-walk';
import type { OwnedStore } from '../store/owned-store';

// One current-root admission feeds the original operation index directly; no persisted stream.
// `scope` walks one subtree below a parent whose identity the caller just observed.
export async function* installCurrentRows(
  store: OwnedStore,
  options: Pick<WalkOptions, 'budget' | 'maxDirectoryEntries' | 'signal'>,
  work?: WalkWork,
  scope?: { path: string; parentNative: NativeIdentity },
): AsyncGenerator<Value> {
  for await (const event of walkNative(
    store.root,
    scope?.path ?? '',
    {
      ...options,
      ...(scope ? { parentNative: scope.parentNative } : {}),
      metadata: 'exclude',
      inspectChild: (child) => {
        if (
          child.pruned ||
          child.type === 'symlink' ||
          child.type === 'other' ||
          child.device !== store.root.binding[3]
        ) {
          return 'prune';
        }
      },
    },
    work,
  )) {
    if (event.tag === 'protected-child') {
      yield ['parent-child', event.parent, event.name, event.type, event.device, event.fileId];
      continue;
    }
    if (event.tag === 'file') {
      if (event.links !== '1') {
        let managed = false;
        try {
          store.codec.options.model.owner(event.path);
          managed = true;
        } catch {
          /* protected/unowned payload */
        }
        if (managed) {
          throw new Error('Aliased managed current file is unsupported.');
        }
      }
      yield ['file', event.path, event.identity];
    } else {
      yield [event.tag === 'directory-open' ? 'dir-open' : 'dir-close', event.path, event.identity];
    }
  }
}
