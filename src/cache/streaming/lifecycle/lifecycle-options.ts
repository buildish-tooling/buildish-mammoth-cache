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

/** Options passed through prepare and post lifecycle operations. */

import type { LifecycleResolver } from '../../../build-tool/lifecycle-types';
import type { NativeOperationOptions } from '../native/native-operation';
// Layering: imports from higher layer(s) `overlay/`; see ../README.md#known-upward-imports.
import type { OverlayMountDriver } from '../overlay/overlay-mount';

export interface LifecycleOptions extends NativeOperationOptions {
  readonly assertCurrent: () => undefined;
  readonly cleanupSignal?: AbortSignal;
  readonly lifecycle?: LifecycleResolver;
  readonly overlayMount?: OverlayMountDriver;
}
