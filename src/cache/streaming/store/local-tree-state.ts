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
 * Grammar for the tree-shaped `activity` and `observations` streams: directory frames,
 * files and complete-unit boundaries, on top of `TreeState`.
 */

import { z } from 'zod';
import { UnitMarkers } from '../codec/unit-markers';
import { Digest, equal, type Value } from '../codec/encoding';
import {
  componentSchema,
  pathSchema,
  shaSchema,
  unitSchema,
  unitKindSchema,
  type Unit,
} from '../codec/schema';
import {
  isWorkspaceScaffolding,
  TreeState,
  recognizedRoot,
  isWorkspaceRoot,
  validateUnit,
} from './tree-state';
import type { LocalSchemas } from './local-schema';
import type { WorkingBudget } from '../codec/working-budget';
import { joinPath } from '../codec/paths';

const openDirectory = z.tuple([z.literal('dir-open'), pathSchema]);
const closeDirectory = z.tuple([z.literal('dir-close'), pathSchema]);
const closeObservationUnit = z.tuple([
  z.literal('unit-close'),
  unitKindSchema,
  pathSchema,
  shaSchema,
]);
const activityUnit = z.tuple([
  z.literal('unit-open'),
  unitKindSchema,
  pathSchema,
  z.enum(['direct', 'subtree']),
  z.enum(['upsert', 'used']),
]);
const closeActivityUnit = z.tuple([z.literal('unit-close'), unitKindSchema, pathSchema]);
interface Projection {
  path: string;
  charge: number;
  evidence: Digest;
}

interface ActiveUnit {
  markers: UnitMarkers | null;
  unit: Unit;
  activity: string;
  decision: string;
  digest: Digest | null;
  expected: string | null;
  owner: string | null;
}

// Protocol: docs/dev/cache-lifecycle-protocol.md#frozen-observation-and-gc-schemas
/** Evidence digests are per-open-directory and charged alongside managed name state. */
export class LocalTreeState {
  private readonly tree: TreeState;
  private readonly activityFile;
  private readonly frames: Projection[] = [];
  private active: ActiveUnit | null = null;
  private closeRoot: string | null = null;
  private required: string | null = null;

  constructor(
    private readonly purpose: 'activity' | 'observations',
    private readonly schemas: LocalSchemas,
    private readonly budget: WorkingBudget,
    private readonly maxEntries = 100000,
    /**
     * Observation rows rendered by this process from its own walk. Their tuple shapes are
     * not parsed again; ordering, owners and evidence digests are still checked.
     */
    private readonly produced = false,
  ) {
    this.tree = new TreeState(budget, maxEntries);
    this.activityFile = z.tuple([z.enum(['upsert', 'used']), componentSchema, schemas.partition]);
  }

  private observation<T>(schema: { parse(value: unknown): T }, value: Value): T {
    return this.produced ? (value as T) : schema.parse(value);
  }

  private frame(): Projection {
    if (!this.frames.length) {
      throw new Error('No observation directory.');
    }
    return this.frames[this.frames.length - 1];
  }

  /** `produced` rows carry the owner capture resolved for them; reading back recomputes it. */
  private owner(path: string, produced?: string): string {
    const partition = produced ?? this.schemas.options.model.owner(path)[0];
    if (this.active && this.active.unit[0] !== 'maven-directory') {
      if (this.active.owner !== null && this.active.owner !== partition) {
        throw new Error('Split local workspace owner.');
      }
      this.active.owner = partition;
    }
    return partition;
  }

  accept(value: Value): void {
    if (!Array.isArray(value) || typeof value[0] !== 'string') {
      throw new Error('Invalid local tree row.');
    }
    const tag = value[0];
    if (this.required !== null && tag !== 'unit-open') {
      throw new Error('Missing local complete unit wrapper.');
    }
    if (this.closeRoot !== null && (tag !== 'dir-close' || value[1] !== this.closeRoot)) {
      throw new Error('Missing local unit root close.');
    }
    if (tag === 'dir-open') {
      const row =
        this.purpose === 'observations'
          ? this.observation(this.schemas.rows.observationDirectory, value)
          : openDirectory.parse(value);
      if (this.active?.unit[2] === 'direct') {
        throw new Error('Directory inside direct local unit.');
      }
      this.tree.open(row[1]);
      this.active?.markers?.directory(row[1]);
      const evidence = new Digest('observation-unit');
      if (this.purpose === 'observations') {
        const fact: Value = ['directory', row[1], row[2]!];
        evidence.update(fact);
        this.active?.digest?.update(fact);
      }
      const charge = 128 + 4 * Buffer.byteLength(row[1]);
      this.budget.retain(charge);
      this.frames.push({
        path: row[1],
        charge,
        evidence,
      });
      if (!this.active && isWorkspaceRoot(this.schemas.options.model, row[1])) {
        this.required = row[1];
      }
    } else if (tag === 'unit-open') {
      const row =
        this.purpose === 'observations'
          ? this.schemas.rows.observationUnit.parse(value)
          : activityUnit.parse(value);
      const unit = unitSchema.parse(row.slice(1, 4));
      validateUnit(this.schemas.options.model, unit);
      if (this.active || !this.tree.emptyDirectory || unit[1] !== this.tree.path) {
        throw new Error('Invalid local unit boundary.');
      }
      this.active = {
        unit,
        activity: row[4],
        decision: this.purpose === 'observations' ? String(row[5]) : 'retain',
        digest: this.purpose === 'observations' ? this.frame().evidence.copy() : null,
        expected: this.purpose === 'observations' ? String(row[6]) : null,
        owner: null,
        markers: null,
      };
      if (this.active.decision === 'delete') {
        this.active.markers = new UnitMarkers(unit);
      }
      this.required = null;
    } else if (tag === 'file' || tag === 'upsert' || tag === 'used') {
      let name: string, partition: string;
      if (this.purpose === 'observations') {
        const row = this.observation(this.schemas.rows.observationFile, value);
        name = row[1];
        partition = row[2];
        const path = joinPath(this.tree.path, name);
        if (this.active && (row[4] !== this.active.activity || row[5] !== this.active.decision)) {
          throw new Error('Mixed local unit decisions.');
        }
        this.active?.digest?.update(['file', path, partition, row[3]]);
      } else {
        const row = this.activityFile.parse(value);
        name = row[1];
        partition = row[2];
        if (this.active && this.active.activity !== row[0]) {
          throw new Error('Mixed local unit activity.');
        }
      }
      const path = joinPath(this.tree.path, name);
      this.tree.file(path);
      this.active?.markers?.file(path);
      if (this.owner(path, this.produced ? partition : undefined) !== partition) {
        throw new Error('Wrong local activity/observation owner.');
      }
      const root = recognizedRoot(this.schemas.options.model, path);
      if (root !== null && (!this.active || this.active.unit[1] !== root || root === path)) {
        throw new Error('Missing local file unit.');
      }
    } else if (tag === 'unit-close') {
      const row =
          this.purpose === 'observations'
            ? closeObservationUnit.parse(value)
            : closeActivityUnit.parse(value),
        a = this.active;
      if (!a || row[1] !== a.unit[0] || row[2] !== a.unit[1] || this.tree.path !== row[2]) {
        throw new Error('Unbalanced local unit.');
      }
      a.markers?.finish();
      if (a.digest) {
        equal(
          [row[3]!, a.expected],
          [a.digest.digest(), a.digest.digest()],
          'observation unit evidence',
        );
      }
      if (a.unit[2] === 'direct') {
        this.tree.endFiles();
      } else {
        this.closeRoot = a.unit[1];
      }
      this.active = null;
    } else if (tag === 'dir-close') {
      const row = closeDirectory.parse(value);
      if (this.active?.unit[1] === row[1]) {
        throw new Error('Missing local unit close.');
      }
      if (row[1] && this.tree.leaf) {
        const probe = row[1] + '/.workspace-directory-probe';
        let owned = true;
        try {
          this.owner(probe);
        } catch (error) {
          if (
            this.purpose !== 'observations' ||
            (this.active && (this.active.owner !== null || this.active.decision !== 'retain')) ||
            !(error instanceof Error) ||
            error.message !== 'Unowned managed path.'
          ) {
            throw error;
          }
          // Physical observation scaffolding is evidence, never a managed contribution.
          owned = false;
        }
        if (
          owned &&
          !(
            this.purpose === 'observations' &&
            isWorkspaceScaffolding(this.schemas.options.model, row[1])
          )
        ) {
          recognizedRoot(this.schemas.options.model, probe);
        }
      }
      this.tree.close(row[1]);
      this.closeRoot = null;
      const f = this.frames.pop();
      if (!f || f.path !== row[1]) {
        throw new Error('Unbalanced observation frame.');
      }
      this.budget.release(f.charge);
    } else {
      throw new Error('Unknown local tree row.');
    }
  }

  finish(): void {
    if (!this.tree.complete || this.active || this.frames.length) {
      throw new Error('Incomplete local tree.');
    }
  }

  dispose(): void {
    this.tree.dispose();
    while (this.frames.length) {
      this.budget.release(this.frames.pop()!.charge);
    }
  }
}
