import fs from 'node:fs';
import path from 'node:path';
import * as ts from './typescript-ns.js';
import { isRecord, realPathThroughLinks } from './generator-core.js';
import { matchStarPattern } from './star-pattern.js';
import { isDeclarationFilename, isRelativeSpecifier, relativeSpecifierOf, runtimeExtensionOf, SPELLED_COMPATIBLE } from './path-identity.js';
import { packageName, readManifest } from './package-specifier.js';
import type { RewriteEdit } from './rewrite.js';

/** Pass one object for all the files of a build: it also keys what the build reads from the disk (package roots and files), so each is read once. */
interface NodeSpecifierOptions {
  /** The program's compiler options: `paths` and `jsx` decide the new text. */
  readonly compilerOptions: ts.CompilerOptions;
  /** The absolute file names of the program's project sources (`projectSources` of rewrite-scan.ts). The checker alone cannot tell a project source from a package file. */
  readonly projectSources: ReadonlySet<string>;
}

export interface NodeSpecifierEdits {
  /** One edit for each changed specifier, in source order. Each replaces the text between the quotes. */
  readonly edits: readonly RewriteEdit[];
  /** Old text to new text of each changed specifier of the file: an import that the rewrite scan adds copies the text of a specifier here. */
  readonly specifiers: ReadonlyMap<string, string>;
}

const JSX_EXTENSIONS = ['.tsx', '.jsx'];
const PROJECT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
/** The extensions that a specifier may spell for a file whose output extension differs. */
const SPELLED_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'];

/** A change to the end of a specifier: drop `strip` characters, then add `add`. */
interface Suffix { readonly strip: number; readonly add: string }
const UNCHANGED: Suffix = { strip: 0, add: '' };

function toPosix(filename: string): string {
  return filename.replace(/\\/g, '/');
}

function isSingleStarPattern(pattern: string): boolean {
  return pattern.indexOf('*') === pattern.lastIndexOf('*');
}

function extensionOf(filename: string, extensions: readonly string[]): string | undefined {
  return extensions.find((extension) => filename.endsWith(extension));
}

/** The path of a project source without its extension. */
function stemOf(target: string): string {
  return target.slice(0, target.length - (extensionOf(target, PROJECT_EXTENSIONS)?.length ?? 0));
}

/** The extension of the file that the build emits for the project source `filename`; undefined when the file is not a kind that emits one. */
function outputExtension(filename: string, options: ts.CompilerOptions): string | undefined {
  if (isDeclarationFilename(filename)) return undefined;
  const extension = extensionOf(filename, JSX_EXTENSIONS);
  if (extension) return options.jsx === ts.JsxEmit.Preserve ? '.jsx' : '.js';
  return runtimeExtensionOf(filename);
}

/** The emitted path corresponding to a project source `file` under `options`, or `file` unchanged when it has no emitted extension. */
export function emittedPathOf(file: string, options: ts.CompilerOptions): string {
  const extension = outputExtension(file, options);
  return extension === undefined ? file : `${stemOf(file)}${extension}`;
}

/**
 * How a specifier that names the path `p` must end so that Node loads `target`, a project source whose emitted file ends in
 * `extension`. Undefined unless `p` is the target path, the target stem with a spelled extension, the stem alone, or the
 * directory of the target when the target is its `index` file.
 */
function suffixFor(p: string, target: string, extension: string): Suffix | undefined {
  const stem = stemOf(target);
  const spelled = extensionOf(p, SPELLED_EXTENSIONS);
  if (spelled && p.slice(0, p.length - spelled.length) === stem) return { strip: spelled.length, add: extension };
  if (p === target) return UNCHANGED;
  if (p === stem) return { strip: 0, add: extension };
  if (`${p}/index` === stem) return { strip: 0, add: `/index${extension}` };
  return undefined;
}

/** Whether `specifier` matches a key of the `paths` option. */
function matchesPaths(specifier: string, paths: unknown): boolean {
  return isRecord(paths) && Object.keys(paths).some((pattern) => isSingleStarPattern(pattern) && matchStarPattern(pattern, specifier) !== undefined);
}

interface DiskAnswers {
  readonly dirs: Map<string, boolean>;
  readonly files: Map<string, boolean>;
}

/** What one build learned from the disk, kept for the options object it passes to every file: a package root, a file. */
const diskAnswers = new WeakMap<NodeSpecifierOptions, DiskAnswers>();

function answersOf(options: NodeSpecifierOptions): DiskAnswers {
  let answers = diskAnswers.get(options);
  if (!answers) {
    answers = { dirs: new Map(), files: new Map() };
    diskAnswers.set(options, answers);
  }
  return answers;
}

function isDirectory(candidate: string, options: NodeSpecifierOptions): boolean {
  const { dirs } = answersOf(options);
  const cached = dirs.get(candidate);
  if (cached !== undefined) return cached;
  const found = fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() === true;
  dirs.set(candidate, found);
  return found;
}

/** The package folder that Node finds for `name`: the nearest `node_modules/<name>` from the folder of the importing file upward. */
function packageRoot(directory: string, name: string, options: NodeSpecifierOptions): string | undefined {
  for (let current = directory; ; current = path.posix.dirname(current)) {
    const candidate = path.posix.join(current, 'node_modules', name);
    if (isDirectory(candidate, options)) return candidate;
    if (path.posix.dirname(current) === current) return undefined;
  }
}

function isFile(filename: string, options: NodeSpecifierOptions): boolean {
  const { files } = answersOf(options);
  const cached = files.get(filename);
  if (cached !== undefined) return cached;
  const found = fs.statSync(filename, { throwIfNoEntry: false })?.isFile() === true;
  files.set(filename, found);
  return found;
}

/** The spelled path of a project source from `file`: relative, with `./` in front, and the emitted extension. */
function relativeSpecifier(file: string, target: string, extension: string): string {
  const relative = path.posix.relative(path.posix.dirname(toPosix(file)), `${stemOf(toPosix(target))}${extension}`);
  return relativeSpecifierOf(relative);
}

/** The new text of a specifier whose target is a project source, or undefined when the specifier stays. */
function projectSourceSpecifier(specifier: string, file: string, target: string, options: ts.CompilerOptions): string | undefined {
  const extension = outputExtension(target, options);
  if (extension === undefined) return undefined;
  if (isRelativeSpecifier(specifier)) {
    // './dir/' names the folder, as './dir' does.
    const base = specifier.replace(/\/+$/, '') || specifier;
    const suffix = suffixFor(path.posix.resolve(path.posix.dirname(toPosix(file)), base), toPosix(target), extension);
    return suffix && base.slice(0, base.length - suffix.strip) + suffix.add;
  }
  return matchesPaths(specifier, options.paths) ? relativeSpecifier(file, target, extension) : undefined;
}

/**
 * The new text of a deep path into a package whose manifest has no `exports`, or undefined when the specifier stays. The
 * runtime files are the package's own, where Node looks for them; the types may come from elsewhere, such as `@types/<name>`.
 */
function packageSpecifier(specifier: string, file: string, options: NodeSpecifierOptions): string | undefined {
  const name = packageName(specifier);
  const deep = specifier.slice(name.length).replace(/\/+$/, '');
  if (deep === '') return undefined;
  const root = packageRoot(path.posix.dirname(toPosix(file)), name, options);
  if (root === undefined) return undefined;
  // readManifest throws for a package.json that is not JSON: the build stops and names the file.
  const manifest = readManifest(`${root}/package.json`);
  if (manifest === undefined || (manifest.exports !== undefined && manifest.exports !== null)) return undefined;
  const runtime = path.posix.join(root, deep);
  if (isFile(runtime, options)) return undefined;
  if (isFile(`${runtime}.js`, options)) return `${name}${deep}.js`;
  if (isFile(`${runtime}/index.js`, options)) return `${name}${deep}/index.js`;
  return undefined;
}

/** The paths that a `paths` alias maps `specifier` to: the targets of its exact key, else of the key with the longest prefix, against the base of the `paths`. */
function aliasPaths(specifier: string, compilerOptions: ts.CompilerOptions): string[] {
  const { paths } = compilerOptions;
  const base = compilerOptions.baseUrl ?? compilerOptions.pathsBasePath;
  if (!isRecord(paths) || typeof base !== 'string') return [];
  const posixBase = toPosix(base);
  let best: { readonly star: string; readonly prefix: number; readonly targets: unknown } | undefined;
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!isSingleStarPattern(pattern)) continue;
    const star = matchStarPattern(pattern, specifier);
    const prefix = pattern.indexOf('*') < 0 ? Infinity : pattern.indexOf('*');
    if (star !== undefined && (!best || prefix > best.prefix)) best = { star, prefix, targets };
  }
  if (!best || !Array.isArray(best.targets)) return [];
  const { star, targets } = best;
  return targets.map((target) => path.posix.resolve(posixBase, toPosix(String(target)).replace('*', star)));
}

/** The project source file names that a resolved module path `candidate` can denote, in TypeScript's resolution order. */
function candidateSourceNames(candidate: string): string[] {
  const spelled = extensionOf(candidate, SPELLED_EXTENSIONS);
  if (spelled !== undefined) {
    const stem = candidate.slice(0, candidate.length - spelled.length);
    const compatible = SPELLED_COMPATIBLE[spelled] ?? [spelled];
    return compatible.map((extension) => `${stem}${extension}`);
  }
  return [
    candidate,
    ...PROJECT_EXTENSIONS.map((extension) => `${candidate}${extension}`),
    ...PROJECT_EXTENSIONS.map((extension) => `${candidate}/index${extension}`),
  ];
}

/** Cached canonical-path index per `projectSources` set so `realPathThroughLinks` is computed at most once per build. */
const canonicalSourcesCache = new WeakMap<ReadonlySet<string>, Map<string, string>>();

function canonicalSourcesOf(projectSources: ReadonlySet<string>): Map<string, string> {
  let cached = canonicalSourcesCache.get(projectSources);
  if (!cached) {
    cached = new Map<string, string>();
    for (const source of projectSources) {
      if (isDeclarationFilename(source)) continue;
      const real = realPathThroughLinks(source);
      if (real !== undefined && !cached.has(real)) cached.set(real, source);
    }
    canonicalSourcesCache.set(projectSources, cached);
  }
  return cached;
}

/**
 * Resolve a `tsconfig` `paths`-aliased specifier to its non-declaration project source in `projectSources`.
 * Checks lexical `path.posix.resolve` matches first so `preserveSymlinks: true` workspace symlinks stay matched
 * before falling back to canonical real paths.
 */
export function resolvePathsAliasTarget(
  specifier: string,
  compilerOptions: ts.CompilerOptions,
  projectSources: ReadonlySet<string>,
): string | undefined {
  const candidates = aliasPaths(specifier, compilerOptions);
  if (candidates.length === 0) return undefined;
  const candidateLists = candidates.map(candidateSourceNames);
  for (const names of candidateLists) {
    const lexical = names.find((name) => projectSources.has(name) && !isDeclarationFilename(name));
    if (lexical !== undefined) return lexical;
  }
  const canonicalSources = canonicalSourcesOf(projectSources);
  for (const names of candidateLists) {
    for (const name of names) {
      const real = realPathThroughLinks(name);
      const matched = real === undefined ? undefined : canonicalSources.get(real);
      if (matched !== undefined) return matched;
    }
  }
  return undefined;
}

/**
 * The project source that a specifier names when the checker gives it no module symbol: a script file (no import or export, so a
 * side-effect import of it has no symbol). A relative specifier names a path; a `paths` alias names the paths of its targets.
 * The names that TypeScript tries, in its order.
 */
function scriptTarget(specifier: string, file: string, options: NodeSpecifierOptions): string | undefined {
  if (!isRelativeSpecifier(specifier)) {
    return resolvePathsAliasTarget(specifier, options.compilerOptions, options.projectSources);
  }
  const resolved = path.posix.resolve(path.posix.dirname(toPosix(file)), specifier.replace(/\/+$/, '') || specifier);
  return candidateSourceNames(resolved).find((name) => options.projectSources.has(name) && !isDeclarationFilename(name));
}

/**
 * The new text of one specifier, or undefined when it stays. A specifier that the checker cannot resolve stays, with one exception:
 * a specifier with no module symbol (a side-effect import of a script file) takes the new text of the project source it names,
 * also through a `paths` alias.
 * It throws only when a package.json that a deep path needs is not a JSON object: `readManifest` names the file.
 */
function newSpecifier(literal: ts.StringLiteral, file: ts.SourceFile, checker: ts.TypeChecker, options: NodeSpecifierOptions): string | undefined {
  const specifier = literal.text;
  // A query or fragment, a URL scheme, an absolute path or a `#` import is no file path that golem knows.
  if (/[?#]/.test(specifier) || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/)/.test(specifier)) return undefined;
  const symbol = checker.getSymbolAtLocation(literal);
  if (!symbol) {
    const script = scriptTarget(specifier, file.fileName, options);
    return script && projectSourceSpecifier(specifier, file.fileName, script, options.compilerOptions);
  }
  const declaration = symbol.declarations[0];
  if (!declaration || !ts.isSourceFile(declaration)) return undefined;
  if (options.projectSources.has(declaration.fileName) && !declaration.isDeclarationFile) {
    return projectSourceSpecifier(specifier, file.fileName, declaration.fileName, options.compilerOptions);
  }
  return isRelativeSpecifier(specifier) ? undefined : packageSpecifier(specifier, file.fileName, options);
}

// `import` then `(`, with whitespace and comments between: `import /* c */ ('./x')`.
const DYNAMIC_IMPORT = /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\(/;

// Characters by code, not a regex literal: emit would print U+2028 raw in one.
const UNSAFE_IN_LITERAL = ['\\', '\n', '\r', '\u2028', '\u2029'];

/** The module specifier of an import declaration, an `export … from`, a dynamic `import()` with one string literal, or an import type (`import("x").T`, which declaration files hold). */
function specifierLiteral(node: ts.Node): ts.StringLiteral | undefined {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const [argument] = node.arguments;
    if (argument !== undefined && ts.isStringLiteral(argument)) return argument;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) return node.argument.literal;
  return undefined;
}

/**
 * The edits that give each relative, `paths` alias and exports-less package deep-path specifier of `file` the text that Node
 * loads as ESM: the extension of the emitted file, `/index.js` for a folder. The target is the checker's own: the source file of the
 * specifier's module symbol, or, for a relative specifier with no symbol, the project source it names. Every other specifier stays.
 */
export function nodeSpecifierEdits(file: ts.SourceFile, checker: ts.TypeChecker, options: NodeSpecifierOptions): NodeSpecifierEdits {
  const edits: RewriteEdit[] = [];
  const specifiers = new Map<string, string>();
  // An import declaration and an `export … from` are top-level statements; only an `import(` call or an import type can sit deeper.
  const dynamic = DYNAMIC_IMPORT.test(file.text);
  const rewrite = (node: ts.Node): undefined => {
    const literal = specifierLiteral(node);
    if (literal) {
      const next = newSpecifier(literal, file, checker, options);
      const start = literal.getStart(file) + 1;
      const quote = file.text.charAt(start - 1);
      // A new text that needs an escape in this literal is a file name that golem does not rewrite: the specifier stays.
      if (next !== undefined && next !== literal.text && ![...UNSAFE_IN_LITERAL, quote].some((character) => next.includes(character))) {
        const end = literal.end - 1;
        edits.push({ start, end, expect: file.text.slice(start, end), text: next });
        specifiers.set(literal.text, next);
      }
    }
    if (dynamic) ts.forEachChild(node, rewrite);
    return undefined;
  };
  for (const statement of file.statements) rewrite(statement);
  return { edits: edits.sort((left, right) => left.start - right.start), specifiers };
}
