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
 * Action state keys written by prepare and read by post. Together with the single-run
 * guard keys (`guard/job-single-run.ts`) they are the whole prepare-to-post handoff kept
 * in host state; everything else is persisted under the cache root.
 */

/**
 * Encoded invocation anchor (`cache/streaming/invocation.ts`): which root, identity and
 * context prepare bound, or a `streaming-disabled` anchor when caching is off.
 */
export const STREAMING_INVOCATION_STATE = 'buildish-mammoth-cache-streaming-invocation';

/** Conservative marker written before any layer path/environment publication is attempted. */
export const STREAMING_LAYER_ADVERTISEMENT_STATE = 'buildish-mammoth-cache-layer-advertisement';

/** Terminal activation witness, written after output/environment and the last lifetime assertion. */
export const STREAMING_LAYER_ACTIVATED_STATE = 'buildish-mammoth-cache-layer-activated';
