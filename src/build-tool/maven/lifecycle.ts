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
 * Maven `BuildToolLifecycle`: no daemons and no capture hooks. Exclusivity relies on the
 * dedicated-root/completed-consumer assumption (Maven has exited before post).
 */

import type { BuildToolLifecycle } from '../lifecycle-types';
import { mavenOverlay } from './overlay';

/** Maven retains the caller's completed-consumer lifetime and ordinary hooks. */
export const mavenLifecycle: BuildToolLifecycle = Object.freeze({
  tool: 'maven',
  overlay: mavenOverlay,
  async assertRestoreConsumersAbsent() {
    // The caller supplies the exclusive Maven window.
  },
  async prepareCapture(_store, _context, ordinaryHooks) {
    await ordinaryHooks();
  },
  async quiesce() {
    return undefined;
  },
  async removeKnownHooks() {
    return [];
  },
} satisfies BuildToolLifecycle);
