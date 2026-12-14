import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalFile, resolveConfig } from './config.js';
import type { GolemConfig } from './config.js';
import { codecKeysPath } from './generated-paths.js';
import { canonicalPath, displayPath, errorMessage, failureText, GolemDiagnosticSeverity, hasErrorCode, isInsideDirectory, isRecord } from './generator-core.js';
import type { GolemDiagnostic } from './generator-core.js';
import { emittedPathOf, nodeSpecifierEdits, resolvePathsAliasTarget } from './node-specifiers.js';
import { writeChanged } from './outputs.js';
import { isDeclarationFilename, isRelativeSpecifier, relativeSpecifierOf, resolveSpelledSource } from './path-identity.js';
import { recordLoadedFiles } from './load-record.js';
import { GeneratorSessionResources, runPipeline } from './pipeline.js';
import type { PipelineState } from './pipeline.js';
import { applyRewrites } from './rewrite.js';
import type { FileRewrite, RewriteEdit } from './rewrite.js';
import { loadRewriteParticipants } from './rewrite-participant.js';
import { projectSources, RewriteScanner } from './rewrite-scan.js';
import { commonDirectory, retainedProgramSession } from './type-analysis/project.js';
import { composeSourceMaps, inlineEmittedSourceMap, pointDeclarationMap, pointSourceMap } from './source-map.js';
import type { SourceMapV3 } from './source-map.js';
import { assertNotSolutionTsconfig, CommandLineError, ConfigParseError, emitWanted, referenceClosure, referencedCommand, referencesRefusal } from './typescript-config.js';
import * as ts from './typescript-ns.js';
import { requestTypeScriptRoot } from './typescript-selection.js';
import { changedPaths, InputScan, InputWatcher, outsideFolder, OwnedOutputIndex, realInputFiles, RunBaseline } from './input-watcher.js';
import type { InputSnapshot } from './input-watcher.js';

interface BuildOptions {
  /**
   * Another build config of the same project: a tsconfig file, or a directory that holds `tsconfig.json`, as `tsc -p` takes it.
   * It lives in the directory of the golem.yaml's tsconfig. Without it the build is that tsconfig.
   */
  readonly project?: string;
  readonly watch: boolean;
  /** `-b` or `--build` was given: the build refuses it before it generates, with the command for each project the tsconfig references. */
  readonly compilerBuild?: boolean;
  /** The golem.yaml the build starts from; `golem.yaml` in the working directory without it. */
  readonly config?: string;
  /** Stops a watching build; the returned promise resolves when the current build has finished. */
  readonly signal?: AbortSignal;
  /** Every argument golem build does not take itself: the check program and the emit program get them unchanged. */
  readonly tscArguments?: readonly string[];
  /** Called after the generate step of each build with the ids of the jobs that executed; a job its record showed to be current is not among them. */
  readonly onGenerated?: (ran: ReadonlySet<string>) => void;
  /**
   * Called once when each build has finished, after a watching build has recorded what it read: `exitCode` is the build's own, 1 for a build that threw.
   * The build prints nothing about its end; the caller says it. An exception from this function is not caught here: a build without `watch` rejects
   * with it, and a build of a watch, the first included, is reported through the watch's own error path while the watch goes on.
   */
  readonly onBuilt?: (run: { readonly label: string; readonly exitCode: number }) => void;
  /**
   * Called with the text of the compiler's report, right after the build wrote it to stdout, during the run and before the emit step; not called for an empty report.
   * An exception from this function fails the build as any other exception of a build does: a build without `watch` rejects with it, a watching build reports it and goes on.
   */
  readonly onCompilerReport?: (report: string) => void;
}

const NO_GOLEM_YAML = 'golem build needs a golem.yaml; run it next to one or pass --config';

/** What a build needs from the project's configuration, read once per build from the compiler's own parse. */
interface Project {
  readonly root: string;
  readonly configFile: string;
  readonly files: readonly string[];
  readonly outDir: string;
  readonly rootDir?: string;
  readonly declarationDir?: string;
  /** The original configuration emits declarations, so the check writes them from the original sources and the build changes their import paths. */
  readonly declaration: boolean;
  /** `noEmit` and `emitDeclarationOnly` leave no JavaScript to emit: the build is the check alone. */
  readonly emitsJavaScript: boolean;
  readonly noEmit: boolean;
  readonly noEmitOnError: boolean;
}

function posix(filename: string): string {
  return filename.split(path.sep).join('/');
}

function stringOption(options: ts.CompilerOptions, name: string): string | undefined {
  const value = options[name];
  return typeof value === 'string' ? value : undefined;
}

/** The golem.yaml a build starts from. Nothing above the working directory is searched. */
async function readGolemConfig(requested: string | undefined, observe: (filename: string) => void): Promise<GolemConfig> {
  const file = path.resolve(requested ?? 'golem.yaml');
  observe(file);
  if (!fs.existsSync(file)) throw new Error(requested === undefined ? NO_GOLEM_YAML : `golem build cannot find ${displayPath(file)}.`);
  return resolveConfig(file, observe);
}

/** The tsconfig to build: the golem.yaml's own, or the alternate `-p` names beside it. */
function resolveProject(project: string | undefined, config: GolemConfig): string {
  if (project === undefined) {
    if (!fs.existsSync(config.tsconfig)) throw new Error(`golem build cannot find ${displayPath(config.tsconfig)}, the tsconfig ${displayPath(config.configFile)} names.`);
    return config.tsconfig;
  }
  const requested = path.resolve(project);
  const stat = fs.statSync(requested, { throwIfNoEntry: false });
  if (!stat) throw new Error(`golem build cannot find ${displayPath(requested)}.`);
  const configFile = canonicalFile(stat.isDirectory() ? path.join(requested, 'tsconfig.json') : requested);
  if (!fs.existsSync(configFile)) throw new Error(`golem build cannot find ${displayPath(configFile)}.`);
  if (path.dirname(configFile) !== path.dirname(config.tsconfig)) {
    throw new Error(`golem build -p ${project} must name a config in the same directory as ${displayPath(config.tsconfig)}, the tsconfig ${displayPath(config.configFile)} names.`);
  }
  return configFile;
}

/**
 * Options that are features of the `tsc` command, not of a program: the command measures its own process, which golem build does not run.
 * `listFiles` is printed by the build from its program; the others are refused with the command that gives them.
 */
const TSC_COMMAND_OPTIONS = [
  { name: 'generateTrace', flag: '--generateTrace <dir>', set: (value: unknown) => typeof value === 'string' && value !== '' },
  { name: 'extendedDiagnostics', flag: '--extendedDiagnostics', set: (value: unknown) => value === true },
  { name: 'explainFiles', flag: '--explainFiles', set: (value: unknown) => value === true },
  { name: 'traceResolution', flag: '--traceResolution', set: (value: unknown) => value === true },
  { name: 'diagnostics', flag: '--diagnostics', set: (value: unknown) => value === true },
] as const;

/** Options that only the `tsc` command takes: they ask it to print or write something other than a build. */
const TSC_COMMANDS = ['showConfig', 'listFilesOnly', 'version', 'help', 'init'] as const;

/** Fail on a configuration the build cannot emit: the tsconfig's, with the forwarded arguments applied. It reads options alone, so it runs before anything is generated. */
function assertSupported(configFile: string, parsed: ts.ParsedProject, named: 'yaml' | 'project'): void {
  const { options } = parsed;
  assertNotSolutionTsconfig(configFile, parsed, named);
  if (stringOption(options, 'outDir') === undefined) throw new Error(`golem build requires compilerOptions.outDir in ${displayPath(configFile)}: it emits the rewritten sources there.`);
  if (stringOption(options, 'outFile') !== undefined) {
    throw new Error(`golem build does not support outFile (${displayPath(configFile)}): TypeScript 7 removed it (TS5102). Emit one file for each source, then bundle with esbuild or Vite and the golem plugin.`);
  }
  for (const name of TSC_COMMANDS) {
    if (options[name] === true) throw new Error(`golem build does not support --${name} (${displayPath(configFile)}): it is a command of tsc, not an option of a build. Run tsc --${name} instead.`);
  }
  // The tsconfig and the forwarded arguments are the same to the build: a setting in either is refused, never ignored.
  for (const option of TSC_COMMAND_OPTIONS) {
    if (option.set(options[option.name])) {
      throw new Error(`golem build does not support ${option.name} (${displayPath(configFile)}): it measures the tsc process. Run tsc -p ${displayPath(configFile)} --noEmit ${option.flag} to get it.`);
    }
  }
}

/** A referenced project with its parse: `tsc -p` reads the declaration output of its sources in place of the sources. */
interface ReferencedProject {
  readonly configFile: string;
  readonly fileNames: readonly string[];
}

/**
 * Parse the referenced projects, and the projects they reference: `tsc` loads the whole closure. A tsconfig that does not exist, a project that is
 * not composite and an error in a referenced file are the compiler's to report, as `tsc -p` reports them: this build reads on without a project that has no tsconfig.
 */
function readReferences(session: ts.ProgramSession, references: readonly ts.ProjectReference[], observe: (filename: string) => void): ReferencedProject[] {
  return referenceClosure(references, (referenced) => session.parseReferencedConfigFile(referenced, observe))
    .flatMap(({ configFile: referenced, parsed }) => (parsed === undefined ? [] : [{ configFile: referenced, fileNames: parsed.fileNames }]));
}

/**
 * The lines that name the project to build first: one for each referenced project that owns a source an import of the program reached
 * and found without a declaration output, with the first such source. The compiler reports the failed import itself.
 */
function unbuiltReferences(references: readonly ReferencedProject[], unbuilt: readonly string[]): string[] {
  const lines = new Map<string, string>();
  for (const source of unbuilt) {
    const owner = references.find((reference) => reference.fileNames.some((file) => path.resolve(file) === path.resolve(source)));
    if (owner !== undefined && !lines.has(owner.configFile)) {
      lines.set(owner.configFile, `${displayPath(owner.configFile)} has not been built: ${displayPath(source)} has no declaration output. Build it first with ${referencedCommand(owner.configFile)}.`);
    }
  }
  return [...lines.values()];
}

/** Read the build settings from a configuration `assertSupported` accepted. */
function readProject(configFile: string, parsed: { readonly options: ts.CompilerOptions; readonly fileNames: readonly string[] }): Project {
  const { options } = parsed;
  const root = path.dirname(configFile);
  const outDir = stringOption(options, 'outDir');
  if (outDir === undefined) throw new Error(`golem build requires compilerOptions.outDir in ${displayPath(configFile)}: it emits the rewritten sources there.`);
  const rootDir = stringOption(options, 'rootDir');
  const declarationDir = stringOption(options, 'declarationDir');
  const noEmit = options.noEmit === true;
  return {
    root,
    configFile,
    files: parsed.fileNames,
    outDir,
    ...(rootDir === undefined ? {} : { rootDir }),
    ...(declarationDir === undefined ? {} : { declarationDir }),
    declaration: options.declaration === true || options.composite === true,
    emitsJavaScript: emitWanted(options, false),
    noEmit,
    noEmitOnError: options.noEmitOnError === true,
  };
}

interface EffectiveRoots {
  readonly canonical: string;
  readonly lexical: string;
}

type SymlinkMode = 'preserve' | 'canonical';

function remappedModelsDir(outDir: string): string {
  return path.join(outDir, '__golem__', 'models');
}

function isRegularFile(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() === true;
}

/** The directory relative to which `outDir` mirrors project sources: explicit `rootDir`, else the common directory of non-declaration sources. */
function resolveEffectiveRoots(project: Project, sources: readonly ts.SourceFile[], symlinkMode: SymlinkMode): EffectiveRoots {
  if (project.rootDir !== undefined) {
    const lexical = path.resolve(project.root, project.rootDir);
    return { canonical: canonicalPath(lexical), lexical };
  }
  const nonDecl = sources.filter((source) => !source.isDeclarationFile);
  const lexical = nonDecl.length > 0 ? commonDirectory(nonDecl.map((source) => path.resolve(source.fileName))) : path.resolve(project.root);
  if (symlinkMode === 'preserve') return { canonical: canonicalPath(lexical), lexical };
  const canonical = nonDecl.length > 0 ? canonicalPath(commonDirectory(nonDecl.map((source) => canonicalPath(source.fileName)))) : canonicalPath(project.root);
  return { canonical, lexical };
}

/** Resolve a relative `model.stringGuard` specifier from `boundaryDirectory` via the TS resolver, falling back to spelled source lookup. */
function resolveRelativeStringGuard(
  session: ts.ProgramSession,
  boundaryDirectory: string,
  specifier: string,
  compilerOptions: ts.CompilerOptions,
): string | undefined {
  const resolved = session.resolveModuleName(specifier, path.join(boundaryDirectory, 'golem.yaml'), compilerOptions).resolvedModule?.resolvedFileName;
  if (resolved !== undefined) return canonicalPath(resolved);
  const matched = resolveSpelledSource(path.resolve(boundaryDirectory, specifier), isRegularFile);
  return matched === undefined ? undefined : canonicalPath(matched);
}

/** Validate that a relative `model.stringGuard` resolves to an emitted non-declaration TypeScript source inside `effectiveRoot`. */
function validateRelativeStringGuard(
  session: ts.ProgramSession,
  boundary: GolemConfig['contracts']['ModelBoundary'],
  compilerOptions: ts.CompilerOptions,
  userSources: readonly ts.SourceFile[],
  effectiveRoot: string,
  lexicalEffectiveRoot: string,
): void {
  const guardSpecifier = boundary?.stringGuardSpecifier;
  if (boundary === undefined || guardSpecifier === undefined || !isRelativeSpecifier(guardSpecifier)) return;
  const canonicalResolved = resolveRelativeStringGuard(session, boundary.directory, guardSpecifier, compilerOptions);
  const emittedSource = canonicalResolved !== undefined && userSources.some(
    (source) => !source.isDeclarationFile
      && canonicalPath(source.fileName) === canonicalResolved
      && relativeToEffectiveRoot(effectiveRoot, lexicalEffectiveRoot, source.fileName) !== undefined,
  );
  if (!emittedSource) {
    throw new Error(
      `RUNM1094: relative model.stringGuard (${JSON.stringify(guardSpecifier)}) must resolve to an emitted non-declaration TypeScript source inside ${displayPath(effectiveRoot)} so compiled validators can import it at runtime.`,
    );
  }
}

/** Exclude emitted declarations whose origin lies inside `modelOutput` (checked lexically and canonically). */
function filterRemappedDeclarations(
  declarations: ts.MemoryEmit,
  isInModelOutput: (filename: string) => boolean,
): ts.MemoryEmit {
  const keptFiles = new Map<string, string>();
  const keptSources = new Map<string, string>();
  for (const [file, text] of declarations.files) {
    const origin = declarations.sources.get(file);
    if (origin !== undefined && isInModelOutput(origin)) continue;
    keptFiles.set(file, text);
    if (origin !== undefined) keptSources.set(file, origin);
  }
  return { ...declarations, files: keptFiles, sources: keptSources };
}

/** Collect generated model sources that already live inside `effectiveRoot` so they participate in specifier rewriting and emit. */
function collectInRootModelSources(
  modelOutput: string | undefined,
  lexicalModelOutput: string | undefined,
  remapModels: boolean,
  effectiveRoot: string,
  lexicalEffectiveRoot: string,
  baseRootNames: readonly string[],
  parsedRootSet: ReadonlySet<string>,
  program: ts.Program,
  observe: (filename: string) => void,
): { readonly files: readonly string[]; readonly emitRootNames: readonly string[]; readonly hasMissing: boolean } {
  const inRootModelDir = modelOutput !== undefined && !remapModels
    ? (lexicalModelOutput !== undefined && isInsideDirectory(lexicalEffectiveRoot, lexicalModelOutput)
      ? lexicalModelOutput
      : isInsideDirectory(effectiveRoot, modelOutput) ? modelOutput : lexicalModelOutput)
    : undefined;
  const files = inRootModelDir === undefined ? [] : collectModelOutputFiles(inRootModelDir);
  for (const file of files) observe(file);
  const emitRootNames = files.length === 0
    ? baseRootNames
    : [...baseRootNames, ...files.filter((file) => !parsedRootSet.has(path.resolve(file)))];
  const hasMissing = files.some(
    (file) => program.getSourceFile(file) === undefined && program.getSourceFile(posix(file)) === undefined,
  );
  return { files, emitRootNames, hasMissing };
}

/** Recursively collect TypeScript source files (excluding declaration files) under `directory`, following symlinks with a cycle guard. */
function collectModelOutputFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  const visitedDirs = new Set<string>();
  const visit = (current: string): void => {
    let realDir: string;
    try {
      realDir = fs.realpathSync(current);
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ELOOP') || hasErrorCode(error, 'ENOTDIR')) return;
      throw error;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch (error) {
          if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ELOOP')) continue;
          throw error;
        }
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (isDir) visit(full);
      else if (isFile && /\.[cm]?ts$/.test(entry.name) && !isDeclarationFilename(entry.name)) found.push(full);
    }
  };
  visit(directory);
  return found.sort();
}

/** Return `target` relative to `effectiveRoot`, checking lexical containment first so `preserveSymlinks: true` symlinks stay inside `effectiveRoot`. */
function relativeToEffectiveRoot(effectiveRoot: string, lexicalEffectiveRoot: string, target: string): string | undefined {
  const lexical = path.resolve(target);
  if (isInsideDirectory(lexicalEffectiveRoot, lexical)) return path.relative(lexicalEffectiveRoot, lexical);
  if (isInsideDirectory(effectiveRoot, lexical)) return path.relative(effectiveRoot, lexical);
  const canonical = canonicalPath(lexical);
  return isInsideDirectory(effectiveRoot, canonical) ? path.relative(effectiveRoot, canonical) : undefined;
}

/** Shared import/export specifier rewriter backed by `applyRewrites` so source maps stay accurate. */
function rewriteModuleSpecifiers(
  session: ts.ProgramSession,
  file: string,
  text: string,
  remapSpecifier: (specifier: string) => string | undefined,
): { readonly code: string; readonly map: SourceMapV3 } | undefined {
  const parsed = session.parseSourceFile(file, text);
  const edits: RewriteEdit[] = [];
  for (const statement of parsed.statements) {
    const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier
      : undefined;
    if (!specifier) continue;
    const next = remapSpecifier(specifier.text);
    if (next === undefined || next === specifier.text) continue;
    const start = specifier.getStart(parsed);
    edits.push({ start, end: specifier.end, expect: text.slice(start, specifier.end), text: JSON.stringify(next) });
  }
  if (edits.length === 0) return undefined;
  return applyRewrites(text, { edits, imports: [], importsAt: 0 }, file);
}

/** Rewrite relative and `paths`-aliased import/export specifiers in a generated model file that point into `effectiveRoot` so they resolve to the emitted JS in `outDir`. */
function remapModelFileImports(
  session: ts.ProgramSession,
  file: string,
  text: string,
  emittedFile: string,
  effectiveRoot: string,
  lexicalEffectiveRoot: string,
  outDir: string,
  compilerOptions: ts.CompilerOptions,
  projectSourcePaths: ReadonlySet<string>,
): { readonly code: string; readonly map: SourceMapV3 } | undefined {
  return rewriteModuleSpecifiers(session, file, text, (specifier) => {
    if (isRelativeSpecifier(specifier)) {
      const rel = relativeToEffectiveRoot(effectiveRoot, lexicalEffectiveRoot, path.resolve(path.dirname(file), specifier));
      if (rel === undefined) return undefined;
      const emittedTarget = emittedPathOf(path.join(outDir, rel), compilerOptions);
      return relativeSpecifierOf(posix(path.relative(path.dirname(emittedFile), emittedTarget)));
    }
    const resolved = resolvePathsAliasTarget(specifier, compilerOptions, projectSourcePaths);
    if (resolved === undefined) return undefined;
    const rel = relativeToEffectiveRoot(effectiveRoot, lexicalEffectiveRoot, resolved);
    if (rel === undefined) return undefined;
    const emittedTarget = emittedPathOf(path.join(outDir, rel), compilerOptions);
    return relativeSpecifierOf(posix(path.relative(path.dirname(emittedFile), emittedTarget)));
  });
}

/** Rewrite static relative import/export specifiers in a project source file that point into `modelOutput` so emit targets `outDir/__golem__/models`. */
function remapStaticModelImports(
  session: ts.ProgramSession,
  file: string,
  text: string,
  modelOutput: string,
  codecImportSpecifier: (fromFile: string, moduleFile: string) => string | undefined,
): { readonly code: string; readonly map: SourceMapV3 } | undefined {
  return rewriteModuleSpecifiers(session, file, text, (specifier) => {
    if (!isRelativeSpecifier(specifier)) return undefined;
    const rawTarget = path.resolve(path.dirname(file), specifier);
    const resolvedTarget = resolveSpelledSource(rawTarget, isRegularFile) ?? rawTarget;
    const canonical = canonicalPath(resolvedTarget);
    if (!isInsideDirectory(modelOutput, canonical)) return undefined;
    return codecImportSpecifier(file, canonical);
  });
}

/** Walk up from `startDir` to find the nearest `package.json` type field (`'module'` or `'commonjs'`). */
function nearestPackageType(startDir: string): 'module' | 'commonjs' {
  let current = path.resolve(startDir);
  for (;;) {
    const manifest = path.join(current, 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (isRecord(parsed) && parsed.type === 'module') return 'module';
      } catch {
        // Ignore malformed package.json and fall through to CommonJS default.
      }
      return 'commonjs';
    }
    const parent = path.dirname(current);
    if (parent === current) return 'commonjs';
    current = parent;
  }
}

/** Resolve CommonJS vs ESNext emit mode for a remapped model file under the project's `compilerOptions.module`. */
function remappedModuleKind(
  sourceFile: string,
  compilerOptions: ts.CompilerOptions,
  packageType: 'module' | 'commonjs',
): ts.ModuleKind {
  if (/\.c[jt]s$/i.test(sourceFile)) return ts.ModuleKind.CommonJS;
  if (/\.m[jt]s$/i.test(sourceFile)) return ts.ModuleKind.ESNext;
  const configured = compilerOptions.module;
  if (configured === ts.ModuleKind.CommonJS) return ts.ModuleKind.CommonJS;
  if (typeof configured === 'number' && configured >= ts.ModuleKind.Node16 && configured <= ts.ModuleKind.NodeNext) {
    return packageType === 'module' ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS;
  }
  return ts.ModuleKind.ESNext;
}

/** Transpile generated model files under `modelOutput` into `outDir/__golem__/models/...`. */
function emitRemappedModelOutput(
  session: ts.ProgramSession,
  modelOutput: string,
  effectiveRoot: string,
  lexicalEffectiveRoot: string,
  outDir: string,
  compilerOptions: ts.CompilerOptions,
  projectSourcePaths: ReadonlySet<string>,
  inline: boolean,
): { readonly files: Map<string, string>; readonly destDir: string } {
  const destDir = remappedModelsDir(outDir);
  const files = new Map<string, string>();
  const kept = Object.entries(compilerOptions).filter(([name]) => name !== 'moduleResolution');
  const wantsMap = compilerOptions.sourceMap === true && !inline;
  const baseTranspileOptions: ts.CompilerOptions = {
    ...Object.fromEntries(kept),
    ...EMIT_OPTIONS,
    sourceMap: true,
    inlineSourceMap: false,
    inlineSources: false,
  };
  const packageType = nearestPackageType(outDir);
  for (const sourceFile of collectModelOutputFiles(modelOutput)) {
    const rel = path.relative(modelOutput, canonicalPath(sourceFile));
    const emittedJs = emittedPathOf(path.join(destDir, rel), compilerOptions);
    const raw = fs.readFileSync(sourceFile, 'utf8');
    const rewritten = remapModelFileImports(session, sourceFile, raw, emittedJs, effectiveRoot, lexicalEffectiveRoot, outDir, compilerOptions, projectSourcePaths);
    const transpileOptions: ts.CompilerOptions = {
      ...baseTranspileOptions,
      module: remappedModuleKind(sourceFile, compilerOptions, packageType),
    };
    const transpiled = session.transpileModule(sourceFile, rewritten?.code ?? raw, transpileOptions);
    const composedMap = transpiled.sourceMapText !== undefined && rewritten !== undefined
      ? pointSourceMap(transpiled.sourceMapText, rewritten.map, `${emittedJs}.map`)
      : transpiled.sourceMapText;
    if (inline) {
      if (composedMap === undefined) throw new Error(`golem build: the compiler wrote no source map for ${displayPath(emittedJs)}.`);
      files.set(emittedJs, inlineEmittedSourceMap(displayPath(emittedJs), transpiled.outputText, composedMap));
    } else if (wantsMap) {
      files.set(emittedJs, transpiled.outputText);
      if (composedMap !== undefined) files.set(`${emittedJs}.map`, composedMap);
    } else {
      files.set(emittedJs, transpiled.outputText.replace(/\r?\n\/\/# sourceMappingURL=[^\r\n]*\s*$/, '\n'));
    }
  }
  return { files, destDir };
}

/** Remove stale files inside `destDir` that are not in `kept`. */
function cleanStaleRemappedModels(destDir: string, kept: ReadonlySet<string>): void {
  if (!fs.existsSync(destDir)) return;
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        if (fs.existsSync(full) && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } else if (!kept.has(path.resolve(full))) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  visit(destDir);
  if (fs.existsSync(destDir) && fs.readdirSync(destDir).length === 0) fs.rmdirSync(destDir);
}

function scanFailure(root: string, errors: readonly GolemDiagnostic[]): Error {
  const location = (diagnostic: GolemDiagnostic): string => (diagnostic.file === undefined ? '' : ` (${displayPath(path.resolve(root, diagnostic.file))}${diagnostic.line === undefined ? '' : `:${diagnostic.line}${diagnostic.column === undefined ? '' : `:${diagnostic.column}`}`})`);
  return new Error([
    `golem rewrite scan reported ${errors.length} error diagnostic${errors.length === 1 ? '' : 's'}:`,
    ...errors.map((diagnostic) => `  ${diagnostic.code}${location(diagnostic)}: ${diagnostic.message}`),
  ].join('\n'));
}

/**
 * The scanner's rewrites with the edits that give each import specifier of a source the text Node loads as ESM. An import
 * the scanner adds for a type-only import copies that import's path text, so it takes the new text of the same specifier.
 */
function withNodeSpecifiers(root: string, sources: readonly ts.SourceFile[], checker: ts.TypeChecker, compilerOptions: ts.CompilerOptions, scanned: ReadonlyMap<string, FileRewrite>): ReadonlyMap<string, FileRewrite> {
  const options = { compilerOptions, projectSources: new Set(sources.map((source) => source.fileName)) };
  const rewrites = new Map(scanned);
  for (const source of sources.filter((candidate) => !candidate.isDeclarationFile)) {
    const { edits, specifiers } = nodeSpecifierEdits(source, checker, options);
    if (edits.length === 0) continue;
    const key = posix(path.relative(root, source.fileName));
    const scan = scanned.get(key);
    rewrites.set(key, {
      edits: [...scan?.edits ?? [], ...edits].sort((left, right) => left.start - right.start || left.end - right.end),
      imports: (scan?.imports ?? []).map((added) => ({ ...added, from: specifiers.get(added.from) ?? added.from })),
      importsAt: scan?.importsAt ?? 0,
    });
  }
  return rewrites;
}

/** The extension of the file that holds a declaration's text in the program that reads it: `.d.ts` is read as `.ts`, `.d.mts` as `.mts`, `.d.cts` as `.cts`. */
const DECLARATION_MODULE = /\.d(\.[cm]?ts)$/;
const DECLARATION_MAP = /\.d\.[cm]?ts\.map$/;

/**
 * Give the declarations the check program emitted from the original sources the import paths Node resolves, as the emitted JavaScript has
 * them (`nodeSpecifierEdits`): a NodeNext consumer reads these files. A declaration's text is read as a module beside its source, so
 * a specifier resolves from where the source's own does, and the edits apply to the declaration. The result is the emitted files with
 * the edited text of those that needed an edit, and the declaration map of each of them pointed at the edited text. The compiler names the source
 * of each output, and the declaration map is found from that, as the JavaScript map is, never from the name of the declaration.
 */
function rewriteDeclarations(session: ts.ProgramSession, project: Project, sources: readonly ts.SourceFile[], rootNames: readonly string[], flags: readonly string[], emitted: ts.MemoryEmit): ReadonlyMap<string, string> {
  // The seam names a source by its resolved path; the overlay takes the program's own file name for it, as the program reads it.
  const projectFiles = new Map(sources.filter((candidate) => !candidate.isDeclarationFile).map((candidate) => [path.resolve(candidate.fileName), candidate.fileName]));
  const declarations = new Map<string, { readonly file: string; readonly text: string; readonly origin: string }>();
  for (const [file, text] of emitted.files) {
    const kind = DECLARATION_MODULE.exec(file)?.[1];
    const origin = emitted.sources.get(file);
    const source = origin === undefined ? undefined : projectFiles.get(origin);
    if (kind === undefined || origin === undefined || source === undefined) continue;
    declarations.set(`${source.slice(0, source.length - path.extname(source).length)}.golem-declaration${kind}`, { file, text, origin });
  }
  if (declarations.size === 0) return emitted.files;
  const overlays = new Map([...declarations].map(([module, { text }]) => [module, text]));
  using program = session.openProgram({ root: project.root, sources: [...rootNames, ...overlays.keys()], configFile: project.configFile, flags, overlays });
  const checker = program.getTypeChecker();
  const options = { compilerOptions: program.getCompilerOptions(), projectSources: new Set(sources.map((source) => source.fileName)) };
  const rewritten = new Map(emitted.files);
  const editMaps = new Map<string, SourceMapV3>();
  for (const [module, { file, text, origin }] of declarations) {
    const declaration = program.getSourceFile(module);
    if (declaration === undefined) throw new Error(`golem build could not read the declaration ${displayPath(file)} to change its import paths.`);
    const { edits } = nodeSpecifierEdits(declaration, checker, options);
    if (edits.length === 0) continue;
    const edited = applyRewrites(text, { edits, imports: [], importsAt: 0 }, file);
    rewritten.set(file, edited.code);
    editMaps.set(origin, edited.map);
  }
  for (const [file, text] of emitted.files) {
    const edit = editMaps.get(emitted.sources.get(file) ?? '');
    if (edit !== undefined && DECLARATION_MAP.test(file)) rewritten.set(file, pointDeclarationMap(text, edit, file));
  }
  return rewritten;
}

/**
 * Keep the files the compiler emitted for each source of the program, and remove those of a source that left the program since
 * the build before: its JavaScript, declaration and maps, and the directories that leave empty inside the output. A file that a
 * source still in the program owns stays. `emitted` names the source the compiler made each output from. Only the files recorded here are removed: a file another tool wrote is never touched.
 */
function settleOutputs(run: BuildRun, project: Project, sources: readonly ts.SourceFile[], emitted: ReadonlyMap<string, string>): void {
  const { emitted: record } = run;
  if (record === undefined) return;
  const local = sources.filter((source) => !source.isDeclarationFile);
  // The seam names a source by its resolved path, and the program by its own file name (with `/` on Windows): both are compared resolved.
  const present = new Set(local.map((source) => path.resolve(source.fileName)));
  for (const [file, source] of emitted) {
    if (present.has(source)) record.set(source, new Set([...record.get(source) ?? [], path.resolve(file)]));
  }
  const kept = new Set([...record].filter(([source]) => present.has(source)).flatMap(([, files]) => [...files]));
  for (const [source, files] of [...record]) {
    if (present.has(source)) continue;
    record.delete(source);
    for (const file of [...files].filter((candidate) => !kept.has(candidate))) {
      fs.rmSync(file, { force: true });
      // Directories that this leaves empty go too, but never the output directory itself or anything above it.
      const inOutput = (directory: string): boolean => [project.outDir, project.declarationDir].some((output) => output !== undefined && output !== directory && isInsideDirectory(output, directory));
      for (let directory = path.dirname(file); inOutput(directory) && fs.existsSync(directory) && fs.readdirSync(directory).length === 0; directory = path.dirname(directory)) fs.rmdirSync(directory);
    }
  }
}

/** The directories this build writes: a watching build builds again once when one of them has vanished. */
function writtenDirectories(project: Project): Set<string> {
  if (project.noEmit) return new Set();
  return new Set([
    ...project.emitsJavaScript ? [project.outDir] : [],
    ...project.declaration ? [project.declarationDir ?? project.outDir] : [],
  ]);
}

/** What one build and the builds after it share: the files a watching build looks at, and the generate step's state. */
interface BuildRun {
  readonly project: string | undefined;
  readonly config: string | undefined;
  readonly tscArguments: readonly string[];
  /** Every file the build read, for a watching build to look at. */
  readonly inputs: Set<string>;
  readonly outputs: Set<string>;
  /** The files the generate step wrote or kept. Generating one is the build's own doing, so it is no change to watch for. */
  readonly owned: Set<string>;
  /** For a watching build: the files the compiler emitted for each source, over all its builds. A source that leaves the program takes them with it. */
  readonly emitted?: Map<string, Set<string>>;
  /** For a watching build, what the build reads first and what it was then: the only baseline a file the build has not met before can have. */
  baseline?: RunBaseline;
  /** Whether the leftovers of an older golem build were looked for: once for each run, not for each build of a watch. */
  oldStateRemoved: boolean;
  readonly generation: GeneratorSessionResources;
  /** The tsconfig the golem.yaml of the last build that read one names. */
  tsconfig?: string;
  readonly onGenerated?: (ran: ReadonlySet<string>) => void;
  readonly onCompilerReport?: (report: string) => void;
  /** The last generate run that finished: the next run reruns only the jobs a changed input reaches. Empty after a failed run. */
  pipeline?: PipelineState;
}

/**
 * Print what `tsc -p` prints for a check: each diagnostic, plain or pretty (the `pretty` option, else when stdout is a terminal), then the
 * files of `listFiles`, then in the pretty form the line that counts the errors.
 */
function reportCheck(root: string, program: ts.Program, diagnostics: readonly ts.Diagnostic[], onReport?: (report: string) => void): void {
  const host = diagnosticHost(root);
  const options = program.getCompilerOptions();
  const listed = options.listFiles === true ? program.getSourceFiles().map((file) => `${file.fileName}${host.getNewLine()}`).join('') : '';
  printReport(`${diagnosticText(root, options, diagnostics)}${listed}${isPretty(options) ? ts.formatErrorSummary(diagnostics, host) : ''}`, onReport);
}

function printReport(output: string, onReport?: (report: string) => void): void {
  if (output === '') return;
  process.stdout.write(output);
  onReport?.(output);
}

function diagnosticHost(root: string): ts.DiagnosticFormatHost {
  return { getCanonicalFileName: (name: string) => name, getCurrentDirectory: () => root, getNewLine: () => os.EOL };
}

/** The `pretty` option, else whether stdout is a terminal. */
function isPretty(options: ts.CompilerOptions): boolean {
  return typeof options.pretty === 'boolean' ? options.pretty : process.stdout.isTTY === true && !process.env.NO_COLOR;
}

/** Each diagnostic as `tsc` prints it, plain or pretty. */
function diagnosticText(root: string, options: ts.CompilerOptions, diagnostics: readonly ts.Diagnostic[]): string {
  const host = diagnosticHost(root);
  return diagnostics.map((diagnostic) => (isPretty(options) ? `${ts.formatDiagnosticsWithColorAndContext([diagnostic], host)}${host.getNewLine()}` : ts.formatDiagnostics([diagnostic], host))).join('');
}

/** The options of the emit program: it emits JavaScript and its maps from the rewritten text, and leaves the check and the declarations to the check program. Each beats a forwarded argument. */
const EMIT_OPTIONS = { noCheck: true, declaration: false, declarationMap: false, composite: false, noEmit: false, emitDeclarationOnly: false, noEmitOnError: false } as const;

/** The build state file that a program with `incremental` or `composite` hands out with its outputs: golem keeps no TypeScript build state, so it is not written. */
const BUILD_INFO = /\.tsbuildinfo$/;

/**
 * Remove what a golem build before the in-process emit kept under `.golem/build/<config name>`: the staged copy of the sources, with the
 * links it holds to the `node_modules` of the project (a link is removed, never entered), and the build state of the check and of the emit.
 * Nothing reads them now. Only these paths go, and then the folders they leave empty. A failure is a warning, once for each run.
 */
function removeOldBuildState(root: string, configFile: string): void {
  const build = path.join(root, '.golem', 'build');
  const directory = path.join(build, path.basename(configFile).replace(/\.json$/, ''));
  try {
    for (const old of ['stage', 'emit.tsbuildinfo', 'check.tsbuildinfo']) fs.rmSync(path.join(directory, old), { recursive: true, force: true });
    for (const folder of [directory, build]) {
      if (fs.existsSync(folder) && fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
    }
  } catch (error) {
    // The leftovers are of no use to the build, so a file system that will not give them up (a permission, a busy file, a file where a folder was) does not stop it.
    if (!['EACCES', 'EPERM', 'EBUSY', 'ENOTDIR', 'ENOTEMPTY'].some((code) => hasErrorCode(error, code))) throw error;
    process.stderr.write(`golem build could not remove ${displayPath(directory)}, which an older golem build left: ${errorMessage(error)}\n`);
  }
}

/** The map file of a JavaScript output. */
const JS_SOURCE_MAP = /\.[cm]?jsx?\.map$/;
/** A JavaScript output. */
const JS_OUTPUT = /\.[cm]?jsx?$/;

/** Write one output of the build in place, as `tsc` does (`writeChanged`). A failure names the file. */
function writeOutput(file: string, text: string): void {
  try {
    writeChanged(file, text, 'inPlace');
  } catch (error) {
    throw new Error(`golem build could not write ${displayPath(file)}: ${errorMessage(error)}`, { cause: error });
  }
}

/**
 * Refuse a build whose compiler would place an output outside the directory it belongs in: the outDir for JavaScript and maps, the declarationDir
 * (else the outDir) for declarations. With no `rootDir`, or one that does not hold every source, a source outside the project folder lands beside
 * itself, where the build would overwrite files of the project. Nothing is written before every output is checked.
 */
function assertContained(project: Project, configFile: string, javascript: ReadonlyMap<string, string>, declarations: ReadonlyMap<string, string>): void {
  const directories: readonly [ReadonlyMap<string, string>, string][] = [[javascript, project.outDir], [declarations, project.declarationDir ?? project.outDir]];
  for (const [files, directory] of directories) {
    for (const file of files.keys()) {
      if (isInsideDirectory(directory, file)) continue;
      throw new Error(`golem build would write ${displayPath(file)} outside ${displayPath(directory)}, because a source of ${displayPath(configFile)} is outside its rootDir or, with no rootDir, outside the project folder. Set rootDir to a folder that holds every source, or keep the sources inside it.`);
    }
  }
}

/** Print the errors of the tsconfig as `tsc` prints them, from a program opened on it. False when the program reports none, so that the refusal's own text is the report. */
function printConfigErrors(session: ts.ProgramSession, root: string, configFile: string, run: BuildRun, observe: (filename: string) => void): boolean {
  using program = session.openProgram({ root, sources: [], configFile, flags: run.tscArguments, onInput: observe });
  const diagnostics = ts.getConfigDiagnostics(program);
  reportCheck(root, program, diagnostics, run.onCompilerReport);
  return diagnostics.length > 0;
}

/** One build: generate, check the original sources, emit the rewritten ones. `changed` are the inputs that changed since the build before. */
async function buildOnce(requestSession: () => ts.ProgramSession, run: BuildRun, changed?: readonly string[]): Promise<number> {
  const { inputs, outputs } = run;
  // Requested in each build, so the generation step's end closes no program session that this build still reads.
  const session = requestSession();
  // The folder of an input outside the root is recorded as it is when the run first reads it, like the input itself.
  let root: string | undefined;
  const observe = (filename: string): void => {
    const file = path.resolve(filename);
    inputs.add(file);
    run.baseline?.observe(file);
    const folder = root === undefined ? undefined : outsideFolder(root, file);
    if (folder !== undefined) run.baseline?.observeFolder(folder);
  };
  const golemConfig = await readGolemConfig(run.config, observe);
  run.tsconfig = golemConfig.tsconfig;
  const configFile = resolveProject(run.project, golemConfig);
  root = path.dirname(configFile);
  for (const input of inputs) {
    const folder = outsideFolder(root, input);
    if (folder !== undefined) run.baseline?.observeFolder(folder);
  }
  observe(configFile);
  requestTypeScriptRoot(root);
  if (!run.oldStateRemoved) {
    run.oldStateRemoved = true;
    removeOldBuildState(root, configFile);
  }
  // The options of the tsconfig with the forwarded arguments applied, as `tsc -p` resolves them. A configuration the build cannot mirror fails before anything is generated.
  const parseOptions = (): ts.ParsedProject => (run.tscArguments.length === 0
    ? session.parseConfigFile(configFile, observe)
    : session.parseConfigFileWithFlags(configFile, run.tscArguments, observe));
  let configured: ts.ParsedProject;
  try {
    configured = parseOptions();
  } catch (error) {
    // Arguments the compiler rejects end the build as they end `tsc`: its diagnostics, with no summary.
    if (error instanceof CommandLineError) {
      printReport(diagnosticText(root, error.options, error.diagnostics), run.onCompilerReport);
      return 1;
    }
    // A tsconfig with errors ends the build before it generates: the errors print as `tsc` prints them. A refusal the program does not report stays the report.
    if (error instanceof ConfigParseError && printConfigErrors(session, root, configFile, run, observe)) return 1;
    throw error;
  }
  assertSupported(configFile, configured, run.project === undefined ? 'yaml' : 'project');
  // The generated files are part of the program the next steps read, so they are written first. A job whose inputs did not change is skipped.
  const previous = run.pipeline;
  run.pipeline = undefined;
  // The compiler output is this build's own: a job that lists the project must not see it change.
  const ignoredDirectories = [stringOption(configured.options, 'outDir'), stringOption(configured.options, 'declarationDir')].filter((directory) => directory !== undefined);
  const generated = await runPipeline(golemConfig.configFile, { session: run.generation, onInput: observe, ignoredDirectories, ...(previous === undefined || changed === undefined ? {} : { previous, changedInputs: changed }) });
  for (const output of generated.owned) run.owned.add(output);
  // The session compares file signatures, and a write within the timestamp resolution of the file system leaves a signature as it was: the files this step wrote are told to it.
  if (generated.ran.size > 0) session.inputsChanged(generated.owned);
  run.pipeline = generated;
  run.onGenerated?.(generated.ran);
  const parsed = generated.ran.size === 0 ? configured : parseOptions();
  if (parsed.fileNames.length === 0) throw new Error(`${displayPath(configFile)} includes no files.`);
  const project = readProject(configFile, parsed);
  const referenced = readReferences(session, parsed.projectReferences, observe);
  // The sources are inputs from here on: a failed check ends the build before any later step reads them.
  for (const filename of parsed.fileNames) observe(filename);
  outputs.clear();
  for (const directory of writtenDirectories(project)) outputs.add(directory);

  // The original sources are what the check program holds; it also writes the declarations, to memory.
  using program = session.openProgram({ root, sources: parsed.fileNames, configFile, flags: run.tscArguments, onInput: observe });
  const writesDeclarations = project.declaration && !project.noEmit;
  let declarations = writesDeclarations ? program.emitToMemory('declarations') : undefined;
  const sources = projectSources(program);
  const parsedRootSet = new Set(parsed.fileNames.map((file) => path.resolve(file)));
  const boundary = golemConfig.contracts.ModelBoundary;
  const lexicalModelOutput = boundary?.output ? path.resolve(boundary.output) : undefined;
  const modelOutput = lexicalModelOutput === undefined ? undefined : canonicalPath(lexicalModelOutput);
  const isInModelOutput = (filename: string): boolean => (lexicalModelOutput !== undefined && isInsideDirectory(lexicalModelOutput, path.resolve(filename)))
    || (modelOutput !== undefined && isInsideDirectory(modelOutput, canonicalPath(filename)));
  const userSources = modelOutput === undefined ? sources : sources.filter((source) => !isInModelOutput(source.fileName));
  const rootSources = modelOutput === undefined
    ? sources
    : sources.filter((source) => !isInModelOutput(source.fileName) || parsedRootSet.has(path.resolve(source.fileName)));
  const symlinkMode: SymlinkMode = program.getCompilerOptions().preserveSymlinks === true ? 'preserve' : 'canonical';
  const { canonical: effectiveRoot, lexical: lexicalEffectiveRoot } = resolveEffectiveRoots(project, rootSources, symlinkMode);
  validateRelativeStringGuard(session, boundary, program.getCompilerOptions(), userSources, effectiveRoot, lexicalEffectiveRoot);
  const remapModels = modelOutput !== undefined
    && lexicalModelOutput !== undefined
    && relativeToEffectiveRoot(effectiveRoot, lexicalEffectiveRoot, lexicalModelOutput) === undefined;
  const rawDiagnostics = ts.getTscDiagnostics(program, declarations?.diagnostics);
  const diagnostics = remapModels
    ? rawDiagnostics.filter((diagnostic) => !(diagnostic.code === 6059 && (diagnostic.text ?? '').includes(modelOutput)))
    : rawDiagnostics;
  reportCheck(root, program, diagnostics, run.onCompilerReport);
  // An import that reached a referenced project with no output yet: name the project to build first, and write nothing.
  const unbuilt = unbuiltReferences(referenced, program.unbuiltReferences());
  if (unbuilt.length > 0) {
    process.stdout.write(`${unbuilt.join('\n')}\n`);
    return 1;
  }
  // When declaration emit was skipped solely due to filtered TS6059 errors on `modelOutput`, retry with `noEmitOnError: false`.
  if (remapModels && writesDeclarations && declarations?.emitSkipped === true && diagnostics.length === 0) {
    using declProgram = session.openProgram({
      root,
      sources: parsed.fileNames,
      configFile,
      flags: run.tscArguments,
      compilerOptionOverrides: { noEmitOnError: false },
      onInput: observe,
    });
    declarations = declProgram.emitToMemory('declarations');
  }
  if (remapModels && declarations !== undefined) {
    declarations = filterRemappedDeclarations(declarations, isInModelOutput);
  }
  const checkFailed = diagnostics.length > 0;
  // Like the compiler: a failed check still emits unless noEmitOnError is set. The exit status is the check's: 2 when it wrote the declarations, else 1.
  const stopped = checkFailed && project.noEmitOnError;
  const checkCode = !checkFailed ? 0 : declarations !== undefined && !stopped && !declarations.emitSkipped ? 2 : 1;
  if (stopped) return checkCode;
  let emittedSources: readonly ts.SourceFile[] = remapModels ? userSources : sources;
  const baseRootNames = remapModels ? parsed.fileNames.filter((file) => !isInModelOutput(file)) : parsed.fileNames;
  for (const source of emittedSources) observe(source.fileName);
  // Nothing is written until the emit has succeeded: a failed build leaves the outputs of the build before as they were.
  const written = declarations === undefined ? new Map<string, string>() : rewriteDeclarations(session, project, emittedSources, baseRootNames, run.tscArguments, declarations);
  if (!project.emitsJavaScript) {
    assertContained(project, configFile, new Map(), written);
    for (const [file, text] of written) writeOutput(file, text);
    settleOutputs(run, project, emittedSources, declarations?.sources ?? new Map());
    return checkCode;
  }
  const checker = program.getTypeChecker();
  const participants = await loadRewriteParticipants(golemConfig.extensions);
  const modelsDir = remappedModelsDir(project.outDir);
  const compilerOptions = program.getCompilerOptions();
  const codecImportSpecifier = remapModels
    ? (fromFile: string, moduleFile: string): string | undefined => {
      const canonicalModule = canonicalPath(moduleFile);
      if (!isInsideDirectory(modelOutput, canonicalModule)) return undefined;
      const relFrom = relativeToEffectiveRoot(effectiveRoot, lexicalEffectiveRoot, fromFile);
      if (relFrom === undefined) return undefined;
      const emittedFrom = path.join(project.outDir, relFrom);
      const emittedTarget = emittedPathOf(path.join(modelsDir, path.relative(modelOutput, canonicalModule)), compilerOptions);
      return relativeSpecifierOf(posix(path.relative(path.dirname(emittedFrom), emittedTarget)));
    }
    : undefined;
  const scanned = new RewriteScanner({ root, boundary: golemConfig.contracts.ModelBoundary, program, checker, codecKeysFile: codecKeysPath(golemConfig.directory), participants, codecImportSpecifier })
    .scanFiles(userSources.map((source) => source.fileName));
  const errors = scanned.diagnostics.filter((diagnostic) => diagnostic.severity === GolemDiagnosticSeverity.Error);
  if (errors.length > 0) throw scanFailure(root, errors);
  for (const warning of scanned.diagnostics) {
    if (warning.severity === GolemDiagnosticSeverity.Warning) process.stderr.write(`${warning.code} (${warning.file === undefined ? '' : displayPath(path.resolve(root, warning.file))}:${warning.line}:${warning.column}): ${warning.message}\n`);
  }
  const inRootModels = collectInRootModelSources(modelOutput, lexicalModelOutput, remapModels, effectiveRoot, lexicalEffectiveRoot, baseRootNames, parsedRootSet, program, observe);
  const { emitRootNames } = inRootModels;
  using specifierProgram = inRootModels.hasMissing
    ? session.openProgram({ root, sources: emitRootNames, configFile, flags: run.tscArguments, onInput: observe })
    : undefined;
  const activeProgram = specifierProgram ?? program;
  if (inRootModels.files.length > 0) {
    const byFile = new Map<string, ts.SourceFile>();
    for (const source of projectSources(activeProgram)) byFile.set(source.fileName, source);
    for (const file of inRootModels.files) {
      const source = activeProgram.getSourceFile(file) ?? activeProgram.getSourceFile(posix(file));
      if (source !== undefined && !source.isDeclarationFile) byFile.set(source.fileName, source);
    }
    emittedSources = [...byFile.values()];
    for (const source of emittedSources) observe(source.fileName);
  }

  // The emit program reads the original paths, with the rewritten text served over the sources that have a call to rewrite or a specifier to change.
  // It skips the check and writes no declaration: the declarations come from the check program, whose types the rewritten text would change.
  const specifierChecker = specifierProgram === undefined ? checker : specifierProgram.getTypeChecker();
  const rewrites = withNodeSpecifiers(root, emittedSources, specifierChecker, activeProgram.getCompilerOptions(), scanned.files);
  const overlays = new Map<string, string>();
  const rewriteMaps = new Map<string, SourceMapV3>();
  for (const source of emittedSources) {
    const rewrite = rewrites.get(posix(path.relative(root, source.fileName)));
    const rewritten = rewrite && applyRewrites(source.text, rewrite, source.fileName);
    let text = rewritten ? rewritten.code : source.text;
    let map = rewritten?.map;
    if (remapModels && codecImportSpecifier !== undefined) {
      const remappedStatic = remapStaticModelImports(session, source.fileName, text, modelOutput, codecImportSpecifier);
      if (remappedStatic !== undefined) {
        text = remappedStatic.code;
        map = map === undefined ? remappedStatic.map : composeSourceMaps(remappedStatic.map, map);
      }
    }
    if (text !== source.text) {
      overlays.set(source.fileName, text);
      if (map !== undefined) rewriteMaps.set(path.resolve(source.fileName), map);
    }
  }
  // An inline map is asked of the compiler as a map file, composed like any other, and written into the JavaScript from the composed map.
  const inline = program.getCompilerOptions().inlineSourceMap === true;
  using emitProgram = session.openProgram({ root, sources: emitRootNames, configFile, flags: run.tscArguments, overlays, compilerOptionOverrides: inline ? { ...EMIT_OPTIONS, sourceMap: true, inlineSourceMap: false } : EMIT_OPTIONS, onInput: observe });
  const emitted = emitProgram.emitToMemory('javascript');
  // A failed emit writes no file: the outputs of the builds before stay as they were. After a failed check the check program already reported what the emit would report.
  if (emitted.emitSkipped || emitted.diagnostics.length > 0) {
    if (!checkFailed) {
      const printed = diagnosticText(root, emitProgram.getCompilerOptions(), emitted.diagnostics);
      process.stdout.write(printed === '' ? `golem build: the compiler emitted no JavaScript for ${displayPath(configFile)}.\n` : printed);
    }
    // The declarations of the check are not written either, so the status is not the check's 2.
    return 1;
  }
  // The compiler names the source of each output; the rewrite map is found from that, never from the `sources` text of the map, which sourceRoot and mapRoot change.
  // A map that is composed keeps every field the compiler wrote, and the mappings name the original. A file with no rewrite keeps the map as the compiler wrote it.
  // With an inline map, the map file is not written: its text is the data URL of the JavaScript file.
  const files = new Map<string, string>();
  for (const [file, text] of emitted.files) {
    if (BUILD_INFO.test(file)) continue;
    const source = emitted.sources.get(file);
    const rewriteMap = source === undefined ? undefined : rewriteMaps.get(path.resolve(source));
    const pointed = (mapText: string): string => (rewriteMap === undefined ? mapText : pointSourceMap(mapText, rewriteMap, file));
    if (JS_SOURCE_MAP.test(file)) {
      if (!inline) files.set(file, pointed(text));
    } else if (inline && JS_OUTPUT.test(file)) {
      const mapText = emitted.files.get(`${file}.map`);
      if (mapText === undefined) throw new Error(`golem build: the compiler wrote no source map for ${displayPath(file)}.`);
      files.set(file, inlineEmittedSourceMap(displayPath(file), text, pointed(mapText)));
    } else files.set(file, text);
  }
  const remapped = remapModels
    ? emitRemappedModelOutput(session, modelOutput, effectiveRoot, lexicalEffectiveRoot, project.outDir, program.getCompilerOptions(), new Set(userSources.map((source) => source.fileName)), inline)
    : undefined;
  if (remapped) {
    for (const [file, text] of remapped.files) files.set(file, text);
  }
  assertContained(project, configFile, files, written);
  for (const [file, text] of [...written, ...files]) writeOutput(file, text);
  if (remapped) cleanStaleRemappedModels(remapped.destDir, new Set([...remapped.files.keys()].map((file) => path.resolve(file))));
  settleOutputs(run, project, emittedSources, new Map([...declarations?.sources ?? [], ...[...emitted.sources].filter(([file]) => files.has(file))]));
  return checkFailed ? checkCode : 0;
}

/**
 * Generate the golem.yaml's code, check the original sources of its tsconfig and emit the rewritten ones into its outDir. The project's
 * compiler checks and emits in process, to memory; the build writes each output that differs from the file on disk. With `watch`, the build repeats when an input changes and ends on `signal`.
 */
export async function runBuild(options: BuildOptions): Promise<{ exitCode: number }> {
  using recording = recordLoadedFiles();
  // A watching build whose golem.yaml cannot be read yet does not end: its first build reports the error, and the watch builds again when the file changes.
  // A golem.yaml that does not exist, and `-b`, end the build as they do without `watch`.
  const requested = path.resolve(options.config ?? 'golem.yaml');
  const first = await readGolemConfig(options.config, () => {}).catch((error: unknown) => {
    if (!options.watch || options.compilerBuild || !fs.existsSync(requested)) throw error;
    return undefined;
  });
  let root = path.dirname(first?.tsconfig ?? requested);
  // Core owns one program session: the generation jobs, the rewrite scan and the build's own programs request this one.
  using generation = new GeneratorSessionResources();
  const program = (): ts.ProgramSession => retainedProgramSession(generation, root);
  // `-b` is refused here, once, before anything is generated or watched: a refusal inside a watching build would be reported and the watch would go on.
  if (options.compilerBuild && first) {
    const configFile = resolveProject(options.project, first);
    requestTypeScriptRoot(root);
    throw referencesRefusal(configFile, program().parseConfigFile(configFile).projectReferences, 'golem build does not take -b or --build: `tsc -b` would also build projects that have no golem.yaml, whose calls golem would not rewrite. A golem.yaml names one project.');
  }
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const outputsPresent = (): boolean => [...outputs].every((directory) => fs.existsSync(directory));
  // Whether the directories the build writes existed when it ended: one that vanishes afterwards, such as a deleted outDir, is rebuilt once.
  // Taken before the build is announced, so a deletion that follows the announcement is seen.
  let wrote = true;
  const state: BuildRun = {
    project: options.project,
    config: options.config,
    tscArguments: options.tscArguments ?? [],
    inputs,
    outputs,
    owned: new Set<string>(),
    ...(options.watch ? { emitted: new Map<string, Set<string>>() } : {}),
    oldStateRemoved: false,
    generation,
    ...(options.onGenerated === undefined ? {} : { onGenerated: options.onGenerated }),
    ...(options.onCompilerReport === undefined ? {} : { onCompilerReport: options.onCompilerReport }),
  };
  // The tsconfig of the last golem.yaml a build could read; for a watch that started on an unreadable one, the golem.yaml's own folder until then.
  const labelOf = (): string => displayPath(options.project === undefined ? state.tsconfig ?? requested : path.resolve(options.project));
  const run = async (changed?: readonly string[], beforeAnnouncing: () => void = () => {}): Promise<number> => {
    const exitCode = await buildOnce(program, state, changed);
    if (state.tsconfig !== undefined) root = path.dirname(state.tsconfig);
    wrote = exitCode === 0 && outputsPresent();
    // The watch baseline is recorded before the build is announced: whoever reacts to the announcement may edit a source at once.
    beforeAnnouncing();
    return exitCode;
  };
  if (!options.watch) {
    const exitCode = await run();
    options.onBuilt?.({ label: labelOf(), exitCode });
    return { exitCode };
  }

  let exitCode = 0;
  const scanOf = (): InputScan => new InputScan(inputs, { root }, realInputFiles);
  // The build's own names, which come and go with the build itself: the directories it writes, the files it generates and the directories it created for them. It changes only when a build ends.
  let own = new OwnedOutputIndex();
  let scan = scanOf();
  // A deleted output directory is seen in the folder above it, so that folder is watched too.
  const outputParents = (): string[] => [...outputs].map((directory) => path.dirname(directory));
  let busy = false;
  let unwatchable = false;
  let starting = true;
  let finish = (): void => {};
  // A folder or file the scan cannot read (a permission, too many open files) is reported once; the watch goes on with the next event.
  let unreadable: string | undefined;
  const watcher = new InputWatcher({
    root: () => root,
    tick: async (installed) => {
      if (options.signal?.aborted) return;
      busy = true;
      try {
        if (starting) {
          // The first build runs as the first tick, so no tick runs beside it. What changed while it ran is told by its baseline, in the tick that follows.
          starting = false;
          try {
            await attempt(undefined);
          } finally {
            // An `onBuilt` that throws is reported by the watcher's error path, and the watch goes on.
            if (!unwatchable) {
              process.stdout.write('Watching for changes.\n');
              watcher.request();
            }
          }
          return;
        }
        let current: InputSnapshot;
        let changed: string[];
        try {
          current = watcher.snapshotWatching(scan, outputParents());
          changed = changedPaths(previous, current, (filename) => own.covers(filename));
          unreadable = undefined;
        } catch (error) {
          const message = failureText(error);
          if (message !== unreadable) process.stderr.write(`${message}\n`);
          unreadable = message;
          return;
        }
        if (changed.length === 0 && !installed && !(wrote && !outputsPresent())) return;
        program().inputsChanged(changed);
        // An install can change any package a job or the compiler read: everything is built again.
        await attempt(installed ? undefined : changed, current);
      } finally {
        busy = false;
        if (options.signal?.aborted || unwatchable) finish();
      }
    },
    onError: (error) => { process.stderr.write(`${failureText(error)}\n`); },
    // Nothing will start another build, so the watch ends, and its exit code says it failed.
    onUnwatchable: () => {
      unwatchable = true;
      if (!busy) finish();
    },
  });
  let previous: InputSnapshot = { files: new Map(), folders: new Map() };
  const attempt = async (changed: readonly string[] | undefined, before = watcher.snapshotWatching(scan, outputParents())): Promise<void> => {
    // The scan from before the build, so an edit or a new file made during it starts the next build. The first build has no
    // inputs yet: its files carry the signature they had when the build first read them.
    const baseline = new RunBaseline(before, root, realInputFiles);
    state.baseline = baseline;
    const record = (): void => {
      // A file the generate step wrote, and the directory it created for it, is the build's own: its signature after the build is the one the next build compares with.
      own = new OwnedOutputIndex([...outputs, ...state.owned]);
      scan = scanOf();
      previous = baseline.settle(watcher.snapshotWatching(scan, outputParents()), (file) => own.covers(file));
    };
    try {
      exitCode = await run(changed, record);
    } catch (error) {
      exitCode = 1;
      wrote = false;
      process.stderr.write(`${failureText(error)}\n`);
      record();
    }
    options.onBuilt?.({ label: labelOf(), exitCode });
  };
  await new Promise<void>((resolve) => {
    finish = () => { watcher.close(); resolve(); };
    const stop = (): void => { if (!busy) finish(); };
    if (options.signal?.aborted) stop();
    else {
      options.signal?.addEventListener('abort', stop, { once: true });
      watcher.start();
    }
  });
  return { exitCode: unwatchable ? 1 : exitCode };
}
