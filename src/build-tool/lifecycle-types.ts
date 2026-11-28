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
 * `BuildToolLifecycle`: the tool-owned operations the streaming cache engine calls during
 * an owned invocation, selected from the bound owner's build tool on every reopen.
 *
 * The tool supplies evidence and side effects (daemon inspection and stop, capture hooks,
 * optional dependency seed and OverlayFS policies); shared cache code keeps every
 * admission decision and cache mutation.
 *
 * Protocol: `docs/dev/cache-lifecycle-protocol.md#build-tool-lifecycle-boundary`.
 */

import type { OwnedStore, Reference } from '../cache/streaming/store/owned-store';
import type { Context } from '../cache/streaming/codec/schema';
import type { CiJobContext } from '../ci';
import type { DependencyLayer } from '../cache/streaming/lifecycle/dependency-layer-descriptor';
import type { MetadataBaseRestore } from '../cache/streaming/metadata/metadata-base-restore';
import type { NativeOperationOptions } from '../cache/streaming/native/native-operation';
import type { Overlay, OverlayCapture } from '../cache/streaming/overlay/overlay';
import type { HandoffEntry } from '../cache/streaming/lifecycle/lifecycle-handoff';
import type { LocalOptions } from '../cache/streaming/store/local-schema';
import type { ResolvedModel } from '../cache/streaming/codec/model';
import type { WorkingBudget } from '../cache/streaming/codec/working-budget';

/** Prepare-time facts that decide whether a layer may be offered. */
export interface LayerInputs {
  /** Whether provisioning verified at least one Gradle wrapper. */
  readonly hasWrapper?: () => boolean;
  /** Pre-existing `GRADLE_RO_DEP_CACHE` value; a seed must not override one. */
  readonly existingDependencyLayer?: string;
}

/**
 * Read-only dependency seed (Gradle `GRADLE_RO_DEP_CACHE`): restored dependency partitions
 * moved into a private invocation directory instead of the live cache root.
 */
export interface DependencyLayerPolicy {
  /** Rejects inputs that conflict with offering a seed (e.g. an existing seed variable). */
  assertInputs(
    model: ResolvedModel,
    owner: Pick<LocalOptions, 'role' | 'access' | 'context'>,
    cleanup: string,
    inputs: LayerInputs,
  ): void;
  prepare(
    store: OwnedStore,
    restored: MetadataBaseRestore,
    cleanup: string,
    inputs: LayerInputs,
    options: NativeOperationOptions,
  ): Promise<DependencyLayer | undefined>;
  /** Validates a recorded descriptor against the bound model and restored key. */
  check(store: OwnedStore, layer: DependencyLayer, key: string | null): void;
  /** Proves the seed directory is still the one prepare created. */
  verify(store: OwnedStore, layer: DependencyLayer): Promise<void>;
  /** Removes the seed directory; refuses (and reports the path) if its identity changed. */
  retire(store: OwnedStore, layer: DependencyLayer, options: NativeOperationOptions): Promise<void>;
  /** Absolute path advertised to later steps. */
  path(store: OwnedStore, layer: DependencyLayer): string;
}

/**
 * Tool-specific OverlayFS rules: which subtree to mount over and how post capture reads the
 * upper layer (see `cache/streaming/overlay.ts`).
 */
export interface OverlayPolicy {
  /** Root-relative mount target (`''` for the whole root), or `undefined` for no overlay. */
  prepareTarget(
    store: OwnedStore,
    restored: MetadataBaseRestore,
    inputs: LayerInputs,
  ): Promise<string | undefined>;
  /** Re-checks on reopen that a recorded target is still eligible. */
  accepts(store: OwnedStore, target: string, entries: readonly HandoffEntry[]): boolean;
  /** Returns the per-path rules for capturing from the merged view versus the upper layer. */
  capture(
    store: OwnedStore,
    overlay: Overlay,
    options: NativeOperationOptions & { readonly signal: AbortSignal },
  ): Promise<OverlayCapture>;
}

// Protocol: docs/dev/cache-lifecycle-protocol.md#build-tool-lifecycle-boundary.
/** Tool operations only; shared cache code retains lifecycle/mutation authority. */
export interface BuildToolLifecycle {
  readonly tool: Context[7];
  readonly dependencyLayer?: DependencyLayerPolicy;
  readonly overlay?: OverlayPolicy;
  /** Fails prepare when a build-tool process may already be using the cache root. */
  assertRestoreConsumersAbsent(signal: AbortSignal): Promise<void>;
  /** Installs capture hooks; `ordinaryHooks` installs the adapter's plain build hooks. */
  prepareCapture(
    store: OwnedStore,
    context: Pick<CiJobContext, 'tempDirectory'>,
    ordinaryHooks: () => Promise<void>,
    layered?: boolean,
  ): Promise<void>;
  /**
   * Establishes the exclusive post window: stops recorded consumers and proves none remain.
   * Throws to skip publication (`skipped-not-quiescent`); returns the sealed installation
   * inventory, if the tool keeps one.
   */
  quiesce(input: ConsumerWindowInput): Promise<Reference | undefined>;
  /** Removes hooks installed under `root`; returns warnings for anything retained. */
  removeKnownHooks(root: string): Promise<readonly string[]>;
}

/** Inputs to {@link BuildToolLifecycle.quiesce}; times are `performance.now()` milliseconds. */
export interface ConsumerWindowInput {
  readonly store: OwnedStore;
  readonly budget: WorkingBudget;
  /** Inventory sealed by an earlier attempt of this post, reused instead of re-reading. */
  readonly installations: Reference | undefined;
  /** Recovery after sources were frozen: verify only, do not run stop clients again. */
  readonly sourcesFrozen: boolean;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  /** Absolute deadline for the whole window. */
  readonly deadline: number;
  /** Per stop-client limit. */
  readonly clientTimeout: number;
  /** How long to wait for daemons to exit after stop acknowledgments. */
  readonly exitGrace: number;
}

/** Always selected from the currently validated owner, including OLD-owner recovery. */
export type LifecycleResolver = (tool: Context[7]) => Promise<BuildToolLifecycle>;
