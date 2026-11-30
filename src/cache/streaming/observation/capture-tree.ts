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
 * Capture's per-entry decisions and the directory frames they reduce into the spool.
 * `CaptureTree` consumes the native walk's events in order: it decides which children to
 * prune, classifies each file's activity and GC decision, and on each directory close
 * writes the directory's edges and its summary row. The spool rows are `Node`s and `Edge`s;
 * `renderObservations` turns them into the `observations` stream.
 */

import { ownsLocalSnapshot, type Partition, type ResolvedModel } from '../codec/model';
import type { PartitionSummaries } from './partition-summaries';
// Layering: imports from higher layer(s) `install/`; see ../README.md#known-upward-imports.
import type { InstallScratch } from '../install/install-scratch';
import type { NativeChild, WalkEvent } from '../native/native-walk';
import type { NativeIdentity } from '../native/native';
import type { WorkingBudget } from '../codec/working-budget';
import type { LocalOptions } from '../store/local-schema';
import { createCacheGlobMatcher } from '../../glob';
import { isCacheMetadataPath } from '../../metadata-paths';
import { isMavenTransientFile } from '../../maven-repository';
import { workspaceKind } from '../../immutable-workspaces';
import { UNIT_MARKER_NAMES } from '../../unit-surfaces';
import { UnitMarkers } from '../codec/unit-markers';
import { isWorkspaceRoot, isWorkspaceScaffolding } from '../store/tree-state';
import type { Unit } from '../codec/schema';

export type Activity = 'none' | 'used' | 'upsert';

export type Decision = 'retain' | 'delete';

// Temporary hierarchical metadata, no body bytes or durable authority.
export type Node = [
  'directory' | 'file',
  string,
  NativeIdentity,
  string | null,
  Activity,
  Decision,
  number,
  number,
  string | null,
  number,
  number,
  Activity,
  Decision,
  number,
  // Directories: offset of the first directory edge (edges list other kinds first).
  number?,
];

export type Edge = ['edge', string, NativeChild['type'], string, string, number | null];

const rank = (a: Activity) => (a === 'upsert' ? 2 : a === 'used' ? 1 : 0);
const maxActivity = (a: Activity, b: Activity): Activity => (rank(a) >= rank(b) ? a : b);

type DirectoryEvent = Extract<WalkEvent, { tag: 'directory-open' | 'directory-close' }>;

type FileEvent = Extract<WalkEvent, { tag: 'file' }>;

type Entry = {
  name: string;
  type: NativeChild['type'];
  device: string;
  id: string;
  offset: number | null;
};

type Frame = {
  path: string;
  native: NativeIdentity;
  entries: Entry[];
  charge: number;
  unitActivity: Activity;
  activityTimes: readonly [string, string];
  activity: Activity;
  allDelete: boolean;
  files: number;
  directActivity: Activity;
  directDelete: boolean;
  directFiles: number;
  directMask: bigint;
  directSingleWriter: boolean;
};

export interface CaptureTreeInput {
  readonly model: ResolvedModel;
  readonly local: LocalOptions;
  readonly budget: WorkingBudget;
  readonly tree: InstallScratch;
  readonly summaries?: PartitionSummaries;
  /** Build cutoff in nanoseconds: newer access marks use, newer changes mark upserts. */
  readonly cutoff: bigint;
  /** GC cutoff in nanoseconds, or `null` when GC is off. */
  readonly gcCutoff: bigint | null;
  /** Whether the handoff carries a publisher sweep. */
  readonly sweep: boolean;
  /** Imported activity, read in walk order. */
  readonly activity: { take(kind: 'file' | 'unit', path: string): Promise<Activity> };
  /** Admission's inherited files, read in walk order; only with a sweep. */
  readonly inherited?: { matches(path: string, identity: NativeIdentity): Promise<boolean> };
  /** Files the overlay captured; they are always upserts. */
  readonly overlayFile?: (path: string) => boolean;
  readonly omitEmptyDirectory?: (path: string) => boolean;
  /** A pruned directory that a configured purge cannot see into. */
  readonly onOpaqueScope?: (path: string) => void;
}

/** One capture's frame stack over the native walk, writing `Node`/`Edge` rows to `tree`. */
export class CaptureTree {
  private readonly frames: Frame[] = [];
  private readonly hard: (path: string) => boolean;
  private readonly worker: boolean;
  private workspace: { root: string; markers: [boolean, string][] } | null = null;
  private root: number | undefined;
  // The walk inspects a file right before yielding it; `file()` reuses that owner.
  private inspected: { path: string; partition: Partition } | null = null;

  constructor(private readonly input: CaptureTreeInput) {
    this.hard = createCacheGlobMatcher(input.model.tuple[3]);
    this.worker = input.local.role === 'distributed-worker';
  }

  /** Offset of the root directory row, once the walk has closed it. */
  get rootOffset(): number {
    if (this.root === undefined) {
      throw new Error('Missing observation root.');
    }
    return this.root;
  }

  /** The walk's `inspectChild`: record the child in its parent and decide whether to prune it. */
  readonly inspect = (c: NativeChild): 'prune' | void => {
    const { model, summaries, budget } = this.input;
    const frame = this.frames[this.frames.length - 1];
    if (!frame || frame.path !== c.parent) {
      throw new Error('Observation child has no active parent.');
    }
    const charge = 160 + 4 * (Buffer.byteLength(c.name) + c.device.length + c.fileId.length);
    budget.retain(charge);
    frame.charge += charge;
    frame.entries.push({
      name: c.name,
      type: c.type,
      device: c.device,
      id: c.fileId,
      offset: null,
    });
    if (c.pruned || this.hard(c.path) || this.hard(c.path + '/.workspace-directory-probe')) {
      summaries?.excluded(c.type, undefined, this.housekeeping(c));
      if (c.type === 'directory') {
        summaries?.prunedDirectory(c.path);
        if (!isCacheMetadataPath(c.path)) {
          this.input.onOpaqueScope?.(c.path);
        }
      }
      return 'prune';
    }
    if (c.type === 'directory') {
      return;
    }
    const partition = this.owner(c.path);
    this.inspected = partition && { path: c.path, partition };
    if (!partition || (model.tuple[2] === 'maven' && isMavenTransientFile(c.name))) {
      summaries?.excluded(c.type, partition?.[0], this.housekeeping(c));
      return 'prune';
    }
    if (c.type !== 'file') {
      throw new Error('Unsupported managed observation child.');
    }
    // Local discovery may omit unknown layouts; imported contribution validators stay strict.
    // The existing physical child projection still protects these files from whole-tree moves.
    if (isWorkspaceScaffolding(model, c.path)) {
      if (this.housekeeping(c)) {
        summaries?.excluded('file', partition[0], true);
      } else {
        summaries?.unsupportedLayout(partition[0], c.path);
      }
      return 'prune';
    }
  };

  async open(e: DirectoryEvent): Promise<void> {
    const { model } = this.input;
    this.mark(e.path, true);
    let unitActivity: Activity = 'none';
    if (isWorkspaceRoot(model, e.path) || this.mavenRepository(e.path)) {
      unitActivity = await this.input.activity.take('unit', e.path);
    }
    if (isWorkspaceRoot(model, e.path)) {
      if (this.workspace) {
        throw new Error('Nested observation workspace.');
      }
      this.workspace = { root: e.path, markers: [] };
    }
    const charge = 128; // Per-directory reduction state.
    this.input.budget.retain(charge);
    this.frames.push({
      path: e.path,
      native: e.identity,
      entries: [],
      charge,
      unitActivity,
      activityTimes: e.activityTimes ?? [e.identity[8], e.identity[9]],
      activity: unitActivity,
      allDelete: true,
      files: 0,
      directActivity: unitActivity,
      directDelete: true,
      directFiles: 0,
      directMask: 0n,
      directSingleWriter: false,
    });
  }

  async file(e: FileEvent): Promise<void> {
    this.mark(e.path, false);
    const p = this.inspected?.path === e.path ? this.inspected.partition : this.owner(e.path)!;
    this.inspected = null;
    const act = this.fileActivity(p, e, await this.input.activity.take('file', e.path));
    const decision = await this.fileDecision(p, e, act);
    this.attach(
      await this.input.tree.append([
        'file',
        e.path,
        e.identity,
        p[0],
        act,
        decision,
        0,
        0,
        null,
        1,
        1,
        act,
        decision,
        1,
      ]),
      act,
      decision,
      1,
      p,
    );
    this.input.summaries?.capturedFile(p[0], e.identity[5]);
  }

  async close(e: DirectoryEvent): Promise<void> {
    const frame = this.frames.pop()!;
    try {
      if (!frame.files && this.input.omitEmptyDirectory?.(e.path)) {
        return;
      }
      const { cutoff, model } = this.input;
      const act =
          BigInt(frame.activityTimes[0]) >= cutoff || BigInt(frame.activityTimes[1]) >= cutoff
            ? 'upsert'
            : frame.activity,
        decision = frame.files > 0 && frame.allDelete ? 'delete' : 'retain';
      const { directMask } = frame;
      if (
        frame.directSingleWriter &&
        (directMask & (directMask - 1n)) !== 0n &&
        model.tuple[2] === 'maven' &&
        e.path.startsWith('repository/')
      ) {
        throw new Error('Maven direct unit splits a snapshot owner.');
      }
      const { kind, complete, directDelete } = this.unit(frame, e.path);
      const offset = await this.writeDirectory(
        frame,
        e,
        act,
        decision,
        kind,
        complete,
        directDelete,
      );
      this.attach(offset, act, decision, frame.files);
    } finally {
      this.input.budget.release(frame.charge);
    }
  }

  /** Releases the budget of frames left open by a failed walk. */
  release(): void {
    for (const frame of this.frames.splice(0)) {
      this.input.budget.release(frame.charge);
    }
  }

  private fileActivity(p: Partition, e: FileEvent, imported: Activity): Activity {
    const { cutoff } = this.input;
    return ownsLocalSnapshot(p, this.input.local) ||
      this.input.overlayFile?.(e.path) ||
      imported === 'upsert' ||
      BigInt(e.identity[8]) >= cutoff ||
      BigInt(e.identity[9]) >= cutoff
      ? 'upsert'
      : imported === 'used' || BigInt(e.identity[7]) >= cutoff
        ? 'used'
        : 'none';
  }

  private async fileDecision(p: Partition, e: FileEvent, act: Activity): Promise<Decision> {
    const { gcCutoff, inherited, model, sweep } = this.input;
    return p[3] === 'aggregate' &&
      (sweep || !(model.dependencyCacheLayer && !this.worker && p[6] === 1)) &&
      act === 'none' &&
      gcCutoff !== null &&
      BigInt(e.identity[8]) < gcCutoff &&
      (!inherited || (await inherited.matches(e.path, e.identity)))
      ? 'delete'
      : 'retain';
  }

  /** The unit a closing directory forms, if any: a workspace or a direct Maven directory. */
  private unit(frame: Frame, path: string) {
    let kind: string | null = null,
      complete = 1,
      directDelete = frame.directDelete;
    const workspace = this.workspace;
    if (workspace?.root === path) {
      kind = workspaceKind(
        path,
        workspace.markers.filter(([dir]) => !dir).map(([, p]) => p),
      );
      const markers = new UnitMarkers([kind, path, 'subtree'] as Unit);
      for (const [dir, p] of workspace.markers) {
        if (dir) {
          markers.directory(p);
        } else {
          markers.file(p);
        }
      }
      try {
        markers.finish();
      } catch {
        complete = 0;
      }
      this.workspace = null;
    } else if (this.mavenRepository(path) && (frame.directFiles || frame.unitActivity !== 'none')) {
      kind = 'maven-directory';
    }
    if (
      kind === 'maven-directory' &&
      frame.entries.some(
        (x) =>
          x.offset === null &&
          x.type !== 'directory' &&
          !isCacheMetadataPath(path + '/' + x.name) &&
          !isMavenTransientFile(x.name),
      )
    ) {
      directDelete = false;
    }
    return { kind, complete, directDelete };
  }

  /** Writes the frame's edges, non-directories first, then the directory row; returns its offset. */
  private async writeDirectory(
    frame: Frame,
    e: DirectoryEvent,
    act: Activity,
    decision: Decision,
    kind: string | null,
    complete: number,
    directDelete: boolean,
  ): Promise<number> {
    const tree = this.input.tree;
    const start = tree.position;
    let split: number | undefined;
    for (const entry of frame.entries) {
      const at = await tree.append([
        'edge',
        entry.name,
        entry.type,
        entry.device,
        entry.id,
        entry.offset,
      ]);
      if (split === undefined && entry.type === 'directory') {
        split = at;
      }
    }
    // Preserve walked scaffolding too: worker replay must co-read the same tree
    // and detect late children there, without treating an unowned directory as payload.
    const end = tree.position;
    return tree.append([
      'directory',
      e.path,
      e.identity,
      null,
      act,
      decision,
      start,
      end,
      kind,
      frame.files,
      complete,
      frame.directActivity,
      frame.directFiles > 0 && directDelete ? 'delete' : 'retain',
      frame.directFiles,
      split ?? end,
    ]);
  }

  /** Records a closed child in its parent frame, or the root offset. */
  private attach(
    offset: number,
    act: Activity,
    decision: Decision,
    files: number,
    directOwner?: Partition,
  ) {
    const parent = this.frames[this.frames.length - 1];
    if (!parent) {
      if (this.root !== undefined) {
        throw new Error('Multiple observation roots.');
      }
      this.root = offset;
      return;
    }
    parent.entries[parent.entries.length - 1].offset = offset;
    parent.activity = maxActivity(parent.activity, act);
    parent.files += files;
    parent.allDelete &&= decision === 'delete';
    if (directOwner) {
      const { model } = this.input;
      parent.directActivity = maxActivity(parent.directActivity, act);
      parent.directFiles++;
      parent.directDelete &&= decision === 'delete';
      const pi = model.partitions.findIndex((p) => p[0] === directOwner[0]);
      parent.directMask |= 1n << BigInt(pi);
      parent.directSingleWriter ||= model.partitions[pi][3] === 'single-writer';
    }
  }

  private owner(path: string): Partition | null {
    try {
      return this.input.model.owner(path);
    } catch (e) {
      if (e instanceof Error && /Unowned|Reserved\/excluded/.test(e.message)) {
        return null;
      }
      throw e;
    }
  }

  private mavenRepository(path: string) {
    return (
      this.input.model.tuple[2] === 'maven' &&
      (path === 'repository' || path.startsWith('repository/'))
    );
  }

  // Only label known cleanup marker locations, and only after an existing omission decision.
  private housekeeping(c: NativeChild) {
    return (
      c.type === 'file' &&
      c.name === 'gc.properties' &&
      this.input.model.tuple[2] === 'gradle' &&
      /^caches\/(?:modules-[^/]+\/(?:.*\/)?|transforms-[^/]+\/|[^/]+\/(?:kotlin-dsl|groovy-dsl|transforms|dependencies-accessors)\/)gc\.properties$/u.test(
        c.path,
      )
    );
  }

  private mark(path: string, directory: boolean) {
    const workspace = this.workspace;
    if (!workspace) {
      return;
    }
    const relative = path.slice(workspace.root.length + 1);
    if (UNIT_MARKER_NAMES.has(relative)) {
      workspace.markers.push([directory, path]);
    }
  }
}
