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
 * The single table of complete-unit kinds and the cache surfaces that hold them. The unit kind
 * enum, workspace root and kind recognition, required markers, capture marker names and each
 * partition's surface layout versions all derive from it, so adding a layout is one table
 * change (see `docs/dev/build-tool-cache-review.md`).
 */

const HASH = '[a-f0-9]{32}';
// Gradle version directories (`8.14.3`, `9.0-rc-1`) start with a digit.
const VERSION_SEGMENT = '[0-9][^/]*';
const VERSION = 'caches/' + VERSION_SEGMENT;

/** One complete-unit kind below a surface. */
export interface UnitKindDescriptor {
  readonly kind: string;
  /** Regex source of the unit root, relative to the managed root. */
  readonly root: string;
  /**
   * Chosen over a later kind with the same root only when one of these files is present
   * directly below the root (accessor JARs versus accessor directories).
   */
  readonly whenAnyFile?: readonly string[];
  /** Files and directories, relative to the root, that a complete unit contains. */
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

/**
 * A directory whose contents Mammoth classifies by layout. `layoutVersion` is part of the
 * compatibility key of every partition that can reach the surface: bump it whenever the
 * surface's kinds, markers, ordinary children or classification change, so older readers
 * skip those partitions instead of meeting content they don't understand.
 */
export interface LayoutSurface {
  readonly surface: string;
  readonly layoutVersion: number;
  /**
   * Surface directories relative to the managed root. A segment is literal, `<version>` (a
   * Gradle version directory) or contains `*` (one or more characters).
   */
  readonly namespaces: readonly string[];
}

/** A Gradle surface whose contents are complete units, apart from listed ordinary children. */
export interface UnitSurface extends LayoutSurface {
  /** Child directories holding ordinary files instead of units. */
  readonly ordinary: readonly string[];
  readonly kinds: readonly UnitKindDescriptor[];
}

export const MAVEN_DIRECTORY = 'maven-directory';

export const GRADLE_UNIT_SURFACES = [
  {
    surface: 'gradle-transforms',
    layoutVersion: 1,
    namespaces: ['caches/<version>/transforms', 'caches/transforms-*'],
    ordinary: [],
    kinds: [
      {
        kind: 'artifact-transform',
        root: `(?:caches/transforms-4|${VERSION}/transforms)/${HASH}`,
        files: ['metadata.bin', 'results.bin'],
        directories: ['transformed'],
      },
    ],
  },
  {
    surface: 'gradle-groovy-dsl',
    layoutVersion: 1,
    namespaces: ['caches/<version>/groovy-dsl'],
    ordinary: [],
    kinds: [
      {
        kind: 'groovy',
        root: `${VERSION}/groovy-dsl/${HASH}`,
        files: ['metadata.bin', 'metadata/metadata.bin'],
        directories: ['classes', 'instrumented', 'metadata'],
      },
    ],
  },
  {
    surface: 'gradle-kotlin-dsl',
    layoutVersion: 1,
    namespaces: ['caches/<version>/kotlin-dsl'],
    // Content-addressed classpath snapshots (Gradle 9.9+).
    ordinary: ['classpath-snapshots'],
    kinds: [
      {
        kind: 'kotlin-script',
        root: `${VERSION}/kotlin-dsl/scripts/${HASH}`,
        files: ['metadata.bin'],
        directories: ['classes', 'instrumented/classes'],
      },
      {
        kind: 'kotlin-accessor-jars',
        root: `${VERSION}/kotlin-dsl/accessors/${HASH}`,
        whenAnyFile: ['classes.jar', 'sources.jar'],
        files: ['metadata.bin', 'classes.jar', 'sources.jar'],
        directories: [],
      },
      {
        kind: 'kotlin-accessor-directories',
        root: `${VERSION}/kotlin-dsl/accessors/${HASH}`,
        files: ['metadata.bin'],
        directories: ['classes', 'sources'],
      },
      {
        kind: 'kotlin-plugin-spec-accessors',
        root: `${VERSION}/kotlin-dsl/accessors/${HASH}-PS`,
        files: ['metadata.bin'],
        directories: ['classes', 'sources'],
      },
      {
        kind: 'kotlin-version-catalog-accessors',
        root: `${VERSION}/kotlin-dsl/accessors/${HASH}-VC`,
        files: ['metadata.bin'],
        directories: ['classes', 'sources'],
      },
      {
        kind: 'kotlin-incremental-compilation',
        root: `${VERSION}/kotlin-dsl/ic/${HASH}`,
        files: [],
        // `ic-state/` is absent until a script's second compile (Gradle 9.9+).
        directories: ['outputs', 'sources'],
      },
    ],
  },
  {
    surface: 'gradle-dependencies-accessors',
    layoutVersion: 1,
    namespaces: ['caches/<version>/dependencies-accessors'],
    ordinary: [],
    kinds: [
      {
        kind: 'version-catalog-accessors',
        root: `${VERSION}/dependencies-accessors/[a-f0-9]{40}`,
        files: ['metadata.bin'],
        directories: ['classes', 'sources'],
      },
    ],
  },
  {
    surface: 'gradle-zinc',
    layoutVersion: 1,
    // Each `zinc-<zinc>_<scala>_<java>` directory is itself one unit.
    namespaces: ['caches/<version>/zinc-*'],
    ordinary: [],
    kinds: [
      {
        kind: 'zinc-compiler-bridge',
        root: `${VERSION}/zinc-[^/]+`,
        files: ['compiler-bridge.jar'],
        directories: [],
      },
    ],
  },
] as const satisfies readonly UnitSurface[];

/**
 * Maven coordinate directories (`maven-directory` units) and the resolver-state files that are
 * never cached (`maven-repository.ts`).
 */
export const MAVEN_SURFACES = [
  { surface: 'maven-repository', layoutVersion: 1, namespaces: ['repository'] },
] as const satisfies readonly LayoutSurface[];

export const LAYOUT_SURFACES: Readonly<Record<'gradle' | 'maven', readonly LayoutSurface[]>> = {
  gradle: GRADLE_UNIT_SURFACES,
  maven: MAVEN_SURFACES,
};

export type GradleUnitKind = (typeof GRADLE_UNIT_SURFACES)[number]['kinds'][number]['kind'];

export type UnitKindName = typeof MAVEN_DIRECTORY | GradleUnitKind;

const GRADLE_KINDS: readonly UnitKindDescriptor[] = GRADLE_UNIT_SURFACES.flatMap(
  (s): readonly UnitKindDescriptor[] => s.kinds,
);

/** Every unit kind, Maven first, then the table order. */
export const UNIT_KIND_NAMES = [
  MAVEN_DIRECTORY,
  ...GRADLE_KINDS.map((k) => k.kind as GradleUnitKind),
] as [UnitKindName, ...UnitKindName[]];

/** Regex source of one segment; `*` matches `star`. */
function segmentSource(segment: string, star = '[^/]+') {
  return segment === '<version>'
    ? VERSION_SEGMENT
    : segment
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
        .join(star);
}

/** Matches paths at or below a surface, apart from its ordinary children. */
export const WORKSPACE_SURFACE_PATTERN = new RegExp(
  '^(?:' +
    GRADLE_UNIT_SURFACES.flatMap((s: UnitSurface) =>
      s.namespaces.map(
        (n) =>
          n
            .split('/')
            .map((segment) => segmentSource(segment))
            .join('/') + (s.ordinary.length ? `(?!/(?:${s.ordinary.join('|')})(?:/|$))` : ''),
      ),
    ).join('|') +
    ')(?:/|$)',
  'u',
);

/** Captures the unit root of a path at or below one. */
export const WORKSPACE_ROOT_PATTERN = new RegExp(
  '^(' + [...new Set(GRADLE_KINDS.map((k) => k.root))].join('|') + ')(?:/|$)',
  'u',
);

const exactRoots = GRADLE_KINDS.map((k) => ({
  descriptor: k,
  exact: new RegExp(`^${k.root}$`, 'u'),
}));

/**
 * The kind of a workspace root, or `undefined` when it is none. `files` are paths below the
 * root that decide between kinds sharing a root.
 */
export function gradleUnitKind(
  root: string,
  files: readonly string[] = [],
): GradleUnitKind | undefined {
  for (const { descriptor, exact } of exactRoots) {
    if (
      exact.test(root) &&
      (!descriptor.whenAnyFile ||
        descriptor.whenAnyFile.some((f) => files.includes(root + '/' + f)))
    ) {
      return descriptor.kind as GradleUnitKind;
    }
  }
  return undefined;
}

const markersByKind = new Map<string, { files: readonly string[]; directories: readonly string[] }>(
  [
    [MAVEN_DIRECTORY, { files: [], directories: [] }],
    ...GRADLE_KINDS.map((k) => [k.kind, { files: k.files, directories: k.directories }] as const),
  ],
);

/** Required marker files and directories of a unit kind. */
export function unitKindMarkers(kind: UnitKindName) {
  const markers = markersByKind.get(kind);
  if (!markers) {
    throw new Error('Unknown unit kind.');
  }
  return markers;
}

/** Every marker path below any unit root, for capture-time marker tracking. */
export const UNIT_MARKER_NAMES: ReadonlySet<string> = new Set(
  GRADLE_KINDS.flatMap((k) => [...k.files, ...k.directories]),
);

/** Literal text before the first and after the last `*` of a segment. */
function affixes(segment: string) {
  return {
    prefix: segment.slice(0, segment.indexOf('*')),
    suffix: segment.slice(segment.lastIndexOf('*') + 1),
  };
}

/** Whether some directory name can match both a glob segment and a namespace segment. */
function segmentsOverlap(glob: string, namespace: string): boolean {
  if (!glob.includes('*')) {
    return new RegExp(`^${segmentSource(namespace)}$`, 'u').test(glob);
  }
  if (!namespace.includes('*') && namespace !== '<version>') {
    // Partition globs match `*` against zero or more characters.
    return new RegExp(`^${segmentSource(glob, '[^/]*')}$`, 'u').test(namespace);
  }
  const g = affixes(glob);
  if (namespace === '<version>') {
    return g.prefix === '' || /^[0-9]/u.test(g.prefix);
  }
  const n = affixes(namespace);
  return (
    (g.prefix.startsWith(n.prefix) || n.prefix.startsWith(g.prefix)) &&
    (g.suffix.endsWith(n.suffix) || n.suffix.endsWith(g.suffix))
  );
}

function globReaches(glob: readonly string[], namespace: readonly string[], g = 0, n = 0): boolean {
  if (n === namespace.length) {
    return true;
  }
  if (g === glob.length) {
    return false;
  }
  return (
    glob[g] === '**' ||
    (segmentsOverlap(glob[g], namespace[n]) && globReaches(glob, namespace, g + 1, n + 1))
  );
}

/**
 * The surfaces whose contents some include glob can match, with their layout versions, in
 * table order. Conservative: a glob that might reach a surface counts, since an extra surface
 * only makes a partition cold for older readers more often, never restores unknown content.
 */
export function reachableSurfaces(
  buildTool: 'gradle' | 'maven',
  includes: readonly string[],
): [string, number][] {
  return LAYOUT_SURFACES[buildTool]
    .filter((s) =>
      s.namespaces.some((n) => includes.some((glob) => globReaches(glob.split('/'), n.split('/')))),
    )
    .map((s) => [s.surface, s.layoutVersion]);
}
