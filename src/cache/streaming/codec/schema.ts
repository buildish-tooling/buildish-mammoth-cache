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
 * Shared zod schemas for protocol scalars and small tuples: canonical integers, names,
 * digests, partition ids, portable relative paths, file modes and the cache `Context`.
 */

import { z } from 'zod';
import { scalar } from './encoding';
import { isCacheMetadataPath } from '../../metadata-paths';
import { UNIT_KIND_NAMES } from '../../unit-surfaces';

// Protocol: docs/dev/cache-protocol.md#profiles-and-common-rules
export const uintSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .refine((v) => !Object.is(v, -0));
export const positiveSchema = uintSchema.refine((v) => v > 0);
export const textSchema = z.string().refine((v) => {
  try {
    scalar(v);
    return true;
  } catch {
    return false;
  }
});
export const nameSchema = textSchema.min(1);
export const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const nonceSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const partitionSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
export const buildToolSchema = z.enum(['gradle', 'maven']);
export const familySchema = z.string().regex(/^mammoth-s1-(?:gradle|maven)-[a-f0-9]{64}$/);
const isText = (v: string) => {
  try {
    scalar(v);
    return true;
  } catch {
    return false;
  }
};
// Regex literals allocate a new object per evaluation; these run per path component.
const SEPARATOR_OR_NUL = /[\\/\0]/;
const DRIVE_PREFIX = /^[a-zA-Z]:/;
// Without the text check: a path that is valid text has only valid-text segments.
const component = (v: string) =>
  v.length > 0 && v !== '.' && v !== '..' && !SEPARATOR_OR_NUL.test(v) && !DRIVE_PREFIX.test(v);
/** Same acceptance as `componentSchema`, without zod's per-parse cost. */
export const isComponent = (v: unknown): v is string =>
  typeof v === 'string' && component(v) && isText(v);
/** Same acceptance as `relativePathSchema`, without zod's per-parse cost. */
export const isRelativePath = (v: unknown): v is string =>
  typeof v === 'string' &&
  isText(v) &&
  (v === '' || (segmentsValid(v) && Buffer.byteLength(v) <= 16384));
// `v.split('/').every(component)` in one scan, without allocating the segments.
function segmentsValid(v: string): boolean {
  let start = 0;
  for (let i = 0; i <= v.length; i++) {
    const c = i < v.length ? v.charCodeAt(i) : 47;
    if (c === 92 || c === 0) {
      return false;
    }
    if (c !== 47) {
      continue;
    }
    const length = i - start;
    if (
      length === 0 ||
      (length <= 2 &&
        v.charCodeAt(start) === 46 &&
        (length === 1 || v.charCodeAt(start + 1) === 46))
    ) {
      return false;
    }
    // A drive prefix: an ASCII letter (`| 32` folds A-Z onto a-z) followed by `:`.
    const letter = v.charCodeAt(start) | 32;
    if (length >= 2 && v.charCodeAt(start + 1) === 58 && letter >= 97 && letter <= 122) {
      return false;
    }
    start = i + 1;
  }
  return true;
}
export const componentSchema = z.string().refine(isComponent);
export const relativePathSchema = z.string().refine(isRelativePath);
/** Cache-root-relative path (`''` is the root) outside the reserved `.mammoth` metadata. */
export const pathSchema = relativePathSchema.refine((v) => !isCacheMetadataPath(v));
export const filePathSchema = pathSchema.refine((v) => v.length > 0);

// Hot-loop parsers: valid input returns directly; invalid input throws the schema's error.
export const parseComponent = (v: string): string =>
  isComponent(v) ? v : componentSchema.parse(v);
export const parseRelativePath = (v: string): string =>
  isRelativePath(v) ? v : relativePathSchema.parse(v);
export const parsePath = (v: string): string =>
  isRelativePath(v) && !isCacheMetadataPath(v) ? v : pathSchema.parse(v);
export const parseFilePath = (v: string): string =>
  v.length > 0 && isRelativePath(v) && !isCacheMetadataPath(v) ? v : filePathSchema.parse(v);
export const countsSchema = z.tuple([uintSchema, uintSchema, uintSchema, uintSchema, uintSchema]);
export type Counts = z.infer<typeof countsSchema>;

/**
 * Cache `Context`: `[provider, repository, workflow, runId, job, runAttempt, sourceRevision,
 * buildTool]`. Identifies one job execution; part of every invocation and writer identity.
 */
export const contextSchema = z.tuple([
  nameSchema,
  nameSchema,
  nameSchema,
  nameSchema,
  nameSchema,
  positiveSchema,
  nameSchema,
  buildToolSchema,
]);
export type Context = z.infer<typeof contextSchema>;

/** Kinds of complete units: a Maven coordinate directory or a Gradle immutable workspace. */
// Derived from the unit-surface table; see test/cache/layout-versions.test.ts.
export const unitKindSchema = z.enum(UNIT_KIND_NAMES);
export type UnitKind = z.infer<typeof unitKindSchema>;

export const scopeSchema = z.enum(['direct', 'subtree']);
/** `[kind, rootPath, scope]`; Maven directories are `direct` (files only), workspaces `subtree`. */
export const unitSchema = z
  .tuple([unitKindSchema, filePathSchema, scopeSchema])
  .refine(([kind, , scope]) => (kind === 'maven-directory') === (scope === 'direct'));
export type Unit = z.infer<typeof unitSchema>;

/** Portable file mode: `0644` plus any execute bits; nothing else is carried. */
export const modeSchema = uintSchema.max(511).refine((v) => v === (0o644 | (v & 0o111)));
export const portableSchema = z.tuple([
  z.literal('portable'),
  uintSchema,
  modeSchema,
  uintSchema,
  shaSchema,
]);
export function unique<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

// Protocol: docs/dev/cache-lifecycle-protocol.md#native-identity-and-evidence
/**
 * `['native', 1, type, device, fileId, size, mode, atimeNs, mtimeNs, ctimeNs, birthtimeNs | null]`:
 * the filesystem identity of one file or directory (see `native/native.ts`).
 */
export const decimalSchema = z.string().regex(/^(?:0|[1-9][0-9]*)$/);
export const nanosecondSchema = z.string().regex(/^(?:0|-?[1-9][0-9]*)$/);
export const nativeIdentitySchema = z.tuple([
  z.literal('native'),
  z.literal(1),
  z.enum(['file', 'directory']),
  decimalSchema,
  decimalSchema,
  decimalSchema,
  uintSchema,
  nanosecondSchema,
  nanosecondSchema,
  nanosecondSchema,
  nanosecondSchema.nullable(),
]);

export const roleSchema = z.enum(['standalone', 'distributed-worker', 'distributed-aggregator']);
export const accessSchema = z.enum(['writable', 'read-only']);
export type Role = z.infer<typeof roleSchema>;

export type Access = z.infer<typeof accessSchema>;
