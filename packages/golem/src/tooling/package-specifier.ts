import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath, displayPath, isInsideDirectory, isRecord, recordOrUndefined } from './generator-core.js';
import { canonicalFilename, isRelativeSpecifier, isTypeScriptSourceFilename, runtimeExtensionOf } from './path-identity.js';
import { matchStarPattern } from './star-pattern.js';

type PackageSpecifierResult =
  | { readonly kind: 'same-package' }
  | { readonly kind: 'package'; readonly specifier: string }
  | { readonly kind: 'unexported'; readonly packageName: string; readonly packageRoot: string };

export interface PackageManifest { readonly root: string; readonly name: string; readonly exports?: unknown }

/** Parsed package.json files, re-read when the file changes (watch mode keeps this process alive). */
const manifests = new Map<string, { readonly ino: number; readonly ctimeMs: number; readonly mtimeMs: number; readonly size: number; readonly name?: string; readonly exports?: unknown }>();

/** A package.json that cannot be read or is no JSON object. The message names the file; the cause is the read or parse error. */
export class ManifestError extends Error {}

/** The JSON object in the package.json `filename`. A file that cannot be read, or whose text is not a JSON object, throws a `ManifestError` that names the file. */
function parseManifest(filename: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
    if (!isRecord(parsed)) throw new Error('the JSON is not an object');
    return parsed;
  }
  catch (error) { throw new ManifestError(`Cannot read ${displayPath(filename)} to resolve a package import: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}

export function readManifest(filename: string): { readonly name?: string; readonly exports?: unknown } | undefined {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(filename, { throwIfNoEntry: false });
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      manifests.delete(canonicalFilename(filename));
      return undefined;
    }
    throw error;
  }
  if (stat === undefined) {
    manifests.delete(canonicalFilename(filename));
    try {
      manifests.delete(canonicalPath(filename));
    } catch {
      // Ignore symlink-loop / non-directory errors when evicting a missing manifest.
    }
    return undefined;
  }
  const key = canonicalPath(filename);
  const cached = manifests.get(key);
  if (cached !== undefined && cached.ino === stat.ino && cached.ctimeMs === stat.ctimeMs && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  const json = parseManifest(filename);
  const manifest = {
    ino: stat.ino,
    ctimeMs: stat.ctimeMs,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    name: typeof json.name === 'string' ? json.name : undefined,
    exports: json.exports,
  };
  manifests.set(key, manifest);
  return manifest;
}

/** The package name at the start of a bare specifier: `pkg` or `@scope/pkg`. */
export function packageName(specifier: string): string {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

/**
 * Throws when a package.json that a lookup of the package import `specifier` (a package name or a `#` import) from `importer`
 * reads is not a JSON object: the nearest one above `importer`, which scopes `imports` and self references, and for a package
 * name the nearest `node_modules/<name>/package.json`. Both TypeScript lanes call it, because the compiler reads such a
 * file as `{}` and does not name it.
 */
export function assertPackageManifestsParse(specifier: string, importer: string): void {
  if (isRelativeSpecifier(specifier) || path.isAbsolute(specifier)) return;
  const name = specifier.startsWith('#') ? undefined : packageName(specifier);
  const nearest = (relative: (directory: string) => string): void => {
    for (let directory = path.dirname(importer); ; directory = path.dirname(directory)) {
      if (readManifest(relative(directory)) !== undefined || path.dirname(directory) === directory) return;
    }
  };
  nearest((directory) => path.join(directory, 'package.json'));
  if (name !== undefined) nearest((directory) => path.join(directory, 'node_modules', name, 'package.json'));
}

/**
 * The package that owns `file`: the nearest package.json with a name. A nameless one (such as `{"type":"module"}`) only scopes module format.
 * `owners` remembers the answer for each directory the walk passes, a directory under an unreadable package.json as no owner, so files of one directory read the file system once. The caller owns its lifetime:
 * keep it only as long as the package.json files cannot change, such as one type checker.
 */
export function nearestManifest(file: string, owners?: Map<string, PackageManifest | undefined>): PackageManifest | undefined {
  const walked: string[] = [];
  let found: PackageManifest | undefined;
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (owners?.has(dir)) { found = owners.get(dir); break; }
    walked.push(dir);
    let manifest: ReturnType<typeof readManifest>;
    try { manifest = readManifest(path.join(dir, 'package.json')); }
    catch (error) {
      // A package.json that cannot be read stays a miss for every directory below it, so the file is read once. The error still reaches this caller.
      if (error instanceof ManifestError && owners) for (const missed of walked) owners.set(missed, undefined);
      throw error;
    }
    if (manifest?.name) { found = { root: dir, name: manifest.name, exports: manifest.exports }; break; }
    if (path.dirname(dir) === dir) break;
  }
  if (owners) for (const dir of walked) owners.set(dir, found);
  return found;
}

/** The name of the package that owns `file`: the nearest package.json with a name. */
export function owningPackageName(file: string): string | undefined {
  return nearestManifest(file)?.name;
}

/** Conditions a generated TypeScript file matches under Node's ESM rules, besides `default`. */
const IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['types', 'import', 'node', 'default']);

/** Runtime Node ESM conditions (excluding `types`), used to ensure `types` never masks a runtime `null` exclusion. */
const RUNTIME_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['import', 'node', 'default']);

/** Conditions used when a workspace compiles another package directly from its `.ts`/`.tsx` source. */
const SOURCE_IMPORT_CONDITIONS: ReadonlySet<string> = new Set(['source', 'types', 'import', 'node', 'default']);

/**
 * The file one exports target names for a subpath, after Node's target rules: the first matching condition (in
 * object order) decides, the first resolvable array item wins, and `null` excludes. `undefined` means no target
 * applies. `capture` fills each `*` of a pattern target.
 */
function resolveTarget(target: unknown, capture: string | undefined, conditions: ReadonlySet<string>): string | null | undefined {
  if (target === null) return null;
  if (typeof target === 'string') {
    if (!target.startsWith('./')) return undefined;
    return capture === undefined ? target : target.replaceAll('*', capture);
  }
  if (Array.isArray(target)) {
    if (target.length === 0) return null;
    for (const item of target) {
      const resolved = resolveTarget(item, capture, conditions);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  if (target && typeof target === 'object') {
    for (const [condition, value] of Object.entries(target)) {
      if (!conditions.has(condition)) continue;
      const resolved = resolveTarget(value, capture, conditions);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
}

/** Node's PACKAGE_EXPORTS_RESOLVE for one subpath: an exact key, else the pattern key with the longest prefix. */
function resolveSubpath(
  map: Readonly<Record<string, unknown>>,
  subpath: string,
  conditions: ReadonlySet<string> = IMPORT_CONDITIONS,
): string | null | undefined {
  if (Object.hasOwn(map, subpath) && !subpath.includes('*')) return resolveTarget(map[subpath], undefined, conditions);
  let best: { readonly key: string; readonly base: string; readonly capture: string } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*');
    if (star === -1 || star !== key.lastIndexOf('*')) continue;
    const capture = matchStarPattern(key, subpath);
    if (capture === undefined) continue;
    const base = key.slice(0, star);
    if (best && (best.base.length > base.length || (best.base.length === base.length && best.key.length >= key.length))) continue;
    best = { key, base, capture };
  }
  return best ? resolveTarget(map[best.key], best.capture, conditions) : undefined;
}

/** The exports field as a map of subpath keys: a string, an array or a condition object with no `.` key is the entry of `.`. */
function subpathMap(exportsField: unknown): Record<string, unknown> {
  return typeof exportsField === 'string' || Array.isArray(exportsField)
    || (exportsField && typeof exportsField === 'object' && !Object.keys(exportsField).some((key) => key.startsWith('.')))
    ? { '.': exportsField }
    : recordOrUndefined(exportsField) ?? {};
}

/** Every string target in one exports entry, whatever condition holds it, in object order. */
function targetStrings(entry: unknown): string[] {
  if (typeof entry === 'string') return [entry];
  if (Array.isArray(entry)) return entry.flatMap(targetStrings);
  if (entry && typeof entry === 'object') return Object.values(entry).flatMap(targetStrings);
  return [];
}

/** The file an exports target names for `file`: itself, or the runtime file beside its declaration or source. */
function exportCandidates(relativeFile: string): readonly string[] {
  const runtimeExt = runtimeExtensionOf(relativeFile);
  if (runtimeExt === undefined) return [relativeFile];
  const match = /(?:\.d)?\.[cm]?ts$/.exec(relativeFile);
  if (!match) return [relativeFile];
  const runtime = `${relativeFile.slice(0, match.index)}${runtimeExt}`;
  return runtime === relativeFile ? [relativeFile] : [relativeFile, runtime];
}

function matchRepeatedStarTarget(pattern: string, candidate: string): string | undefined {
  const parts = pattern.split('*');
  const stars = parts.length - 1;
  if (stars === 0) return candidate === pattern ? '' : undefined;
  const remaining = candidate.length - (pattern.length - stars);
  if (remaining < 0 || remaining % stars !== 0) return undefined;
  const captureLen = remaining / stars;
  const capture = candidate.slice(parts[0].length, parts[0].length + captureLen);
  return parts.join(capture) === candidate ? capture : undefined;
}

function proposedSubpaths(map: Readonly<Record<string, unknown>>, candidates: readonly string[]): string[] {
  const proposals: string[] = [];
  const seen = new Set<string>();
  for (const [key, entry] of Object.entries(map)) {
    for (const target of targetStrings(entry)) {
      if (!target.startsWith('./')) continue;
      const normalized = target.slice(2);
      for (const candidate of candidates) {
        let subpath: string | undefined;
        if (!normalized.includes('*')) {
          if (normalized === candidate && !key.includes('*')) subpath = key;
        } else if (key.indexOf('*') !== -1 && key.indexOf('*') === key.lastIndexOf('*')) {
          const capture = matchRepeatedStarTarget(normalized, candidate);
          if (capture !== undefined) subpath = key.replace('*', capture);
        }
        if (subpath !== undefined && !seen.has(subpath)) {
          seen.add(subpath);
          proposals.push(subpath);
        }
      }
    }
  }
  return proposals;
}

/**
 * The subpath through which Node resolves to `relativeFile`. Each exports entry proposes a subpath for the file;
 * the proposal stands only if resolving that subpath forward, with Node's precedence, `null` and condition rules,
 * lands on the file again.
 */
function subpathFor(exportsField: unknown, relativeFile: string): string | undefined {
  const map = subpathMap(exportsField);
  const candidates = exportCandidates(relativeFile);
  const proposals = proposedSubpaths(map, candidates);

  // Pass 1: standard Node + TypeScript import conditions across all entries.
  for (const subpath of proposals) {
    const resolved = resolveSubpath(map, subpath, IMPORT_CONDITIONS);
    if (resolved && candidates.includes(resolved.slice(2))) return subpath;
  }

  if (!isTypeScriptSourceFilename(relativeFile)) return undefined;

  // Pass 2: workspace `source` condition on runtime-backed entries (preferring entries valid in published Node ESM).
  for (const subpath of proposals) {
    const stdResolved = resolveSubpath(map, subpath, IMPORT_CONDITIONS);
    const runtimeResolved = resolveSubpath(map, subpath, RUNTIME_IMPORT_CONDITIONS);
    if (stdResolved === null || runtimeResolved === null || runtimeResolved === undefined) continue;
    const sourceResolved = resolveSubpath(map, subpath, SOURCE_IMPORT_CONDITIONS);
    if (sourceResolved && candidates.includes(sourceResolved.slice(2))) return subpath;
  }

  // Pass 3: workspace `source`-only entries (still respecting `null` exclusions under both import and runtime conditions).
  for (const subpath of proposals) {
    const stdResolved = resolveSubpath(map, subpath, IMPORT_CONDITIONS);
    const runtimeResolved = resolveSubpath(map, subpath, RUNTIME_IMPORT_CONDITIONS);
    if (stdResolved === null || runtimeResolved === null) continue;
    const sourceResolved = resolveSubpath(map, subpath, SOURCE_IMPORT_CONDITIONS);
    if (sourceResolved && candidates.includes(sourceResolved.slice(2))) return subpath;
  }

  return undefined;
}

/** Whether Node, resolving `name` from `consumerRoot`, finds the package at `packageRoot`: the nearest `node_modules/<name>` decides. */
function installedAt(consumerRoot: string, name: string, packageRoot: string): boolean {
  for (let dir = consumerRoot; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return canonicalPath(candidate) === canonicalPath(packageRoot);
    if (path.dirname(dir) === dir) return false;
  }
}

/**
 * How code in `fromFile` imports `file`: relatively when the file's package is the consumer's own, or by the owning
 * package's name plus the `exports` subpath that reaches `file`. The owner is the nearest package.json with a name. It
 * is the consumer's own package when it is the package of `fromFile`, or when it holds the consumer's root: a named
 * monorepo root above an app owns the folders beside the app, and an app imports them as it imports its own files.
 * `consumerRoot` is the root of the app or job whose generated code imports `file`.
 */
export function packageSpecifier(file: string, fromFile: string, consumerRoot: string): PackageSpecifierResult {
  const owner = nearestManifest(file);
  const consumer = nearestManifest(fromFile);
  const canonicalOwnerRoot = owner === undefined ? undefined : canonicalPath(owner.root);
  if (!owner || canonicalOwnerRoot === undefined || (consumer !== undefined && canonicalOwnerRoot === canonicalPath(consumer.root)) || isInsideDirectory(canonicalOwnerRoot, canonicalPath(consumerRoot))) {
    return { kind: 'same-package' };
  }
  const relativeFile = path.relative(owner.root, file).replace(/\\/g, '/');
  if (owner.exports === undefined || owner.exports === null) {
    // Without an `exports` field Node serves every file by its path, so the runtime file's path is the subpath. That
    // holds only where the package name resolves to this folder; a named folder that nothing installs has no import path.
    return installedAt(consumerRoot, owner.name, owner.root)
      ? { kind: 'package', specifier: `${owner.name}/${exportCandidates(relativeFile).at(-1)}` }
      : { kind: 'unexported', packageName: owner.name, packageRoot: owner.root };
  }
  const subpath = subpathFor(owner.exports, relativeFile);
  if (subpath === undefined) return { kind: 'unexported', packageName: owner.name, packageRoot: owner.root };
  return { kind: 'package', specifier: subpath === '.' ? owner.name : `${owner.name}/${subpath.replace(/^\.\//, '')}` };
}
