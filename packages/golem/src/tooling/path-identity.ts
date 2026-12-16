import { normalize, relative, resolve } from 'node:path';

import { canonicalPath } from './generator-core.js';
import { isRelativeSpecifier } from './plan-support.js';
export { isRelativeSpecifier };

export function canonicalFilename(filename: string): string {
  return normalize(resolve(filename));
}

/**
 * Stable source identity used in generated metadata.  Absolute paths are
 * useful while resolving a program but would make generated output depend on
 * the checkout directory.  Keep the first portable workspace boundary and
 * discard the machine-specific prefix.
 */
export function portableRelativeFilename(filename: string, root: string): string {
  return relative(canonicalFilename(root), canonicalFilename(filename)).replace(/\\/g, '/');
}

/** The specifier for a path that `relative` made from a folder: `./` in front unless it is already relative, as a path into a `.shared` folder is not. */
export function relativeSpecifierOf(relativePath: string): string {
  return isRelativeSpecifier(relativePath) ? relativePath : `./${relativePath}`;
}

/** Whether a path lies in a `node_modules` folder, whichever separator it uses. */
export function inNodeModules(filename: string): boolean {
  return filename.split(/[\\/]/).includes('node_modules');
}

/**
 * Whether `filename` belongs to an installed package: `node_modules` is in its path, and still in its real path. A workspace
 * package linked into `node_modules` keeps that path under `preserveSymlinks`, but its real path lies elsewhere, and it is
 * the project's own code.
 */
export function isInstalledFile(filename: string): boolean {
  return inNodeModules(filename) && inNodeModules(canonicalPath(filename));
}

const DECLARATION_FILENAME = /\.d\.(?:[^./\\]+\.)?[cm]?ts$/;
const TYPESCRIPT_SOURCE_FILENAME = /\.(?:[cm]?ts|tsx)$/;

/** Whether `filename` is a TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`, or arbitrary-extension `.d.<ext>.ts`). */
export function isDeclarationFilename(filename: string): boolean {
  return DECLARATION_FILENAME.test(filename);
}

/** Whether `filename` is a non-declaration TypeScript source file (`.ts`, `.tsx`, `.mts`, or `.cts`). */
export function isTypeScriptSourceFilename(filename: string): boolean {
  return TYPESCRIPT_SOURCE_FILENAME.test(filename) && !isDeclarationFilename(filename);
}

const RUNTIME_EXTENSIONS: Readonly<Record<string, string>> = {
  '.ts': '.js',
  '.mts': '.mjs',
  '.cts': '.cjs',
  '.js': '.js',
  '.mjs': '.mjs',
  '.cjs': '.cjs',
  '.json': '.json',
};
const RUNTIME_EXTENSION_KEYS = Object.keys(RUNTIME_EXTENSIONS);

/** The runtime extension corresponding to a `.ts`/`.mts`/`.cts`/`.js`/`.mjs`/`.cjs`/`.json` filename, or `undefined`. */
export function runtimeExtensionOf(filename: string): string | undefined {
  const found = RUNTIME_EXTENSION_KEYS.find((extension) => filename.endsWith(extension));
  return found === undefined ? undefined : RUNTIME_EXTENSIONS[found];
}

/** Compatible source extensions for each spelled extension, in TypeScript's resolution order. */
export const SPELLED_COMPATIBLE: Readonly<Record<string, readonly string[]>> = {
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.jsx'],
  '.ts': ['.ts'],
  '.mts': ['.mts'],
  '.cts': ['.cts'],
  '.tsx': ['.tsx'],
};

const SPELLED_EXTENSION_KEYS = Object.keys(SPELLED_COMPATIBLE);
const EXTENSIONLESS_SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

/**
 * Resolve a spelled target path (such as `./guard.js`, `./guard.mjs`, or extensionless `./guard`) to the
 * first matching source path for which `exists(candidate)` returns true, following `SPELLED_COMPATIBLE` order.
 */
export function resolveSpelledSource(target: string, exists: (candidate: string) => boolean): string | undefined {
  const spelled = SPELLED_EXTENSION_KEYS.find((extension) => target.endsWith(extension));
  if (spelled !== undefined) {
    const stem = target.slice(0, target.length - spelled.length);
    for (const extension of SPELLED_COMPATIBLE[spelled] ?? [spelled]) {
      const candidate = `${stem}${extension}`;
      if (exists(candidate)) return candidate;
    }
    return undefined;
  }
  if (exists(target)) return target;
  for (const extension of EXTENSIONLESS_SOURCE_EXTENSIONS) {
    const candidate = `${target}${extension}`;
    if (exists(candidate)) return candidate;
  }
  return undefined;
}
