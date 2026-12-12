// The plan entry of golem-model (`golem.plan`): it reads the `model` block of golem.yaml and declares the models job. It is light: it imports no TypeScript, no yaml and no generator code.
import fs from 'node:fs';
import path from 'node:path';
import type { GolemPlanEntry, JobFacts, JobOutput, ModelBoundaryValue, CodecsHostValue, GeneratorSession, GolemProfile, InputObserver, PlanContext, PlannedJob } from '@exprtlabs/golem/generator-api';
import type { Code } from '@exprtlabs/golem/internal/emitter';
import type { StringGuardApplyOn } from '@exprtlabs/golem/internal/schema';
import type { SchemaGraph, SchemaNode } from '@exprtlabs/golem/internal/schema-graph';
import { canonicalPath, checkedSuffixes, CODECS_HOST, displayPath, isInsideDirectory, isRecord, isRelativeSpecifier, MODEL_BOUNDARY } from '@exprtlabs/golem/internal/plan-support';

/** Default directory for generated model files, relative to the models job root. */
export const DEFAULT_MODEL_OUTPUT = '.golem/models';

/** Default i18n translator function name written in generated scan files. */
export const DEFAULT_ISSUE_MESSAGES_FUNCTION = 't';

/** Default filename for generated i18n scan files. */
export const ISSUE_MESSAGES_FILENAME = 'issue-messages.generated.ts';

const ISSUE_MESSAGES_FUNCTION_PATTERN = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

export const STRING_GUARD_EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export interface StringGuardConfig {
  readonly module: string;
  readonly exportName: string;
  readonly applyOn: StringGuardApplyOn;
}

export interface IssueMessagesConfig {
  readonly function: string;
  readonly output: string;
  readonly packages: readonly string[];
}

export function defaultModelOutput(root: string): string {
  return path.join(root, DEFAULT_MODEL_OUTPUT);
}

export interface ModelContext {
  readonly root: string;
  /** The golem.yaml's directory, whose `.golem/` holds the codec keys; defaults to `root`. */
  readonly directory?: string;
  /** File-name endings that make a file below `root/src` a model source; defaults to `.model.ts` and `.models.ts`. */
  readonly suffixes?: readonly string[];
  readonly output?: string;
  readonly sources?: readonly string[];
  /** Additional discovery candidates (such as explicit controller sources from `ts-openapi`) that may declare inline DTOs. */
  readonly extraSources?: readonly string[];
  /** The tsconfig the job's program opens from, absolute: the one the golem.yaml names. Omitted means the nearest `tsconfig.json` from `root` upward. */
  readonly tsconfig?: string;
  readonly profile: GolemProfile;
  /** The `golem.yaml` default for the `exact` option of a model that sets none; omitted means `true`. */
  readonly exact?: boolean;
  /** Optional i18n issue message stamping and scan-file generation config. */
  readonly issueMessages?: IssueMessagesConfig;
  /** Optional project-level synchronous string predicate run on authored string fields. */
  readonly stringGuard?: StringGuardConfig;
  readonly manifestInputs?: readonly string[];
  /** The absolute output folders of the golem-mode SDK jobs in the same golem.yaml: the model job writes one codecs file for each (`sdkCodecsFile`). */
  readonly sdkOutputs?: readonly string[];
  readonly onInput?: InputObserver;
  readonly session?: GeneratorSession;
}

/** What the generator receives: the context of the models job without what the host adds. */
export type ModelOptions = Omit<ModelContext, 'onInput' | 'session'>;

/** The golem.yaml key of the block that this package registers (`golem.block` in its package.json). */
export const MODEL_BLOCK = 'model';

/** The hook where an extension changes the code the model job emits for a validator. Its participant type belongs to this package. */
export const VALIDATOR_ENHANCER_HOOK = 'model.validatorEnhancer';

/**
 * The participant of `VALIDATOR_ENHANCER_HOOK`. It takes nothing and returns the Code of the enhancer function that a class model passes as `enhanceValidator`,
 * which the generated file calls with each validator of a model that validates. At most one extension fills the hook.
 */
export type ValidatorEnhancerParticipant = () => Code;

/** The hook where an extension adds data, keyed by its name, to the codec the model job emits. Its participant type is `CodecDataParticipant`. */
export const CODEC_DATA_HOOK = 'model.codecData';

/**
 * The participant of `CODEC_DATA_HOOK`. It takes the schema graph and one node, and returns the value for that node's codec, or undefined for none. The
 * value must be JSON data. The model job writes it as `data: { <extension name>: <value> }`, and the extension adds the type of its key to
 * `CodecExtensionData` of `@exprtlabs/golem/internal/model-runtime` by declaration merging.
 */
export type CodecDataParticipant = (graph: SchemaGraph, node: SchemaNode) => unknown;

/** The file-name endings of a model file when the block lists none. */
export const DEFAULT_MODEL_SUFFIXES: readonly string[] = ['.model.ts', '.models.ts'];

/** The error for a `model.sources` entry whose real path is outside the golem.yaml folder: the yaml and the API stop with this text. */
export function outsideModelsRootMessage(entry: string, root: string): string {
  return `RUNM1075: model.sources entry ${displayPath(entry)} is outside the golem.yaml folder ${displayPath(root)}. The model block generates only files inside that folder.`;
}

function nonempty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonempty string.`);
  return value;
}

/** The block as a record: an empty `model:` is a block with every default. */
function blockOf(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new TypeError('model must be an object.');
  for (const key of Object.keys(value)) {
    if (!['sources', 'suffixes', 'output', 'issueMessages', 'stringGuard'].includes(key)) throw new Error(`Unknown model key: ${key}.`);
  }
  return value;
}

function parseFnRef(rawFn: unknown, label: string): { readonly module: string; readonly exportName: string } {
  const text = nonempty(rawFn, label).trim();
  const hash = text.indexOf('#');
  if (hash <= 0 || text.indexOf('#', hash + 1) !== -1) {
    throw new Error(`${label} must be "<moduleSpecifier>#<exportName>" with a valid identifier export name; got ${JSON.stringify(text)}.`);
  }
  const module = text.slice(0, hash);
  const exportName = text.slice(hash + 1);
  if (!module || /\s/.test(module) || !STRING_GUARD_EXPORT_PATTERN.test(exportName)) {
    throw new Error(`${label} must be "<moduleSpecifier>#<exportName>" with a valid identifier export name; got ${JSON.stringify(text)}.`);
  }
  return { module, exportName };
}

function parseStringGuardConfig(raw: unknown): StringGuardConfig | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (typeof raw === 'string') {
    return { ...parseFnRef(raw, 'model.stringGuard'), applyOn: 'ingress' };
  }
  if (isRecord(raw)) {
    for (const key of Object.keys(raw)) {
      if (!['fn', 'applyOn'].includes(key)) {
        throw new Error(`Unknown model.stringGuard key: ${key}.`);
      }
    }
    const parsed = parseFnRef(raw.fn, 'model.stringGuard.fn');
    let applyOn: StringGuardApplyOn;
    if (raw.applyOn === undefined) {
      applyOn = 'ingress';
    } else if (raw.applyOn === 'ingress' || raw.applyOn === 'both') {
      applyOn = raw.applyOn;
    } else {
      throw new Error(`model.stringGuard.applyOn must be "ingress" or "both"; got ${JSON.stringify(raw.applyOn)}.`);
    }
    return { ...parsed, applyOn };
  }
  throw new TypeError('model.stringGuard must be false, "<module>#<export>", or { fn, applyOn }.');
}

function parseIssueMessagesConfig(
  raw: unknown,
  directory: string,
  root: string,
  modelOutput: string,
): IssueMessagesConfig | undefined {
  if (raw === undefined) return undefined;
  const record: Record<string, unknown> = raw === null ? {} : (() => {
    if (!isRecord(raw)) throw new TypeError('model.issueMessages must be an object.');
    return raw;
  })();
  for (const key of Object.keys(record)) {
    if (!['function', 'output', 'packages'].includes(key)) {
      throw new Error(`Unknown model.issueMessages key: ${key}.`);
    }
  }
  const fnName = record.function === undefined
    ? DEFAULT_ISSUE_MESSAGES_FUNCTION
    : nonempty(record.function, 'model.issueMessages.function').trim();
  if (!ISSUE_MESSAGES_FUNCTION_PATTERN.test(fnName)) {
    throw new Error(`model.issueMessages.function must be a valid JavaScript identifier or dotted member expression; got ${JSON.stringify(fnName)}.`);
  }
  const resolvedOutput = record.output === undefined
    ? path.join(modelOutput, ISSUE_MESSAGES_FILENAME)
    : canonicalPath(path.resolve(directory, nonempty(record.output, 'model.issueMessages.output')));
  if (!isInsideDirectory(root, resolvedOutput)) {
    throw new Error(`model.issueMessages.output ${displayPath(resolvedOutput)} must lie inside the golem.yaml folder ${displayPath(root)}.`);
  }
  if (fs.existsSync(resolvedOutput) && fs.statSync(resolvedOutput).isDirectory()) {
    throw new Error('model.issueMessages.output must not be a directory.');
  }
  let packages: string[] = [];
  if (record.packages !== undefined) {
    if (!Array.isArray(record.packages)) throw new TypeError('model.issueMessages.packages must be an array.');
    packages = record.packages.map((entry): string => {
      const resolved = canonicalPath(path.resolve(directory, nonempty(entry, 'model.issueMessages.packages entry')));
      if (!isInsideDirectory(root, resolved)) {
        throw new Error(`model.issueMessages.packages entry ${displayPath(resolved)} must lie inside the golem.yaml folder ${displayPath(root)}.`);
      }
      return resolved;
    });
    if (new Set(packages).size !== packages.length) {
      throw new Error('Duplicate model.issueMessages.packages entries.');
    }
    for (const pkgDir of packages) {
      if (canonicalPath(path.join(pkgDir, ISSUE_MESSAGES_FILENAME)) === resolvedOutput) {
        throw new Error(`model.issueMessages.output ${displayPath(resolvedOutput)} collides with package scan output in ${displayPath(pkgDir)}.`);
      }
    }
  }
  return { function: fnName, output: resolvedOutput, packages };
}

export const plan: GolemPlanEntry<ModelOptions> = {
  declare({ directory, tsconfig, profile, exact, block, onInput }: PlanContext): readonly PlannedJob<ModelOptions>[] {
    const value = blockOf(block);
    // The job scans from the folder of golem.yaml.
    const root = canonicalPath(directory);
    onInput?.(root);
    const output = canonicalPath(value.output === undefined ? defaultModelOutput(root) : path.resolve(directory, nonempty(value.output, 'model.output')));
    if (fs.existsSync(output) && !fs.statSync(output).isDirectory()) throw new Error('model.output must be a directory.');
    let sources: string[] | undefined;
    if (value.sources !== undefined) {
      if (!Array.isArray(value.sources) || !value.sources.length) throw new Error('model.sources must be a nonempty array.');
      sources = value.sources.map((source): string => {
        const requested = path.resolve(directory, nonempty(source, 'model source'));
        onInput?.(requested);
        const resolved = canonicalPath(requested);
        onInput?.(resolved);
        return resolved;
      });
      if (new Set(sources).size !== sources.length) throw new Error('Duplicate model sources.');
      // The paths are real paths already, so a link to a file outside the root shows as that file.
      for (const source of sources) if (!isInsideDirectory(root, source)) throw new Error(outsideModelsRootMessage(source, root));
    }
    const sourceSuffixes = checkedSuffixes(value.suffixes, 'model.suffixes');
    const suffixes = sourceSuffixes ?? DEFAULT_MODEL_SUFFIXES;
    const issueMessages = parseIssueMessagesConfig(value.issueMessages, directory, root, output);
    const stringGuard = parseStringGuardConfig(value.stringGuard);
    const options: ModelOptions = {
      root, directory, output, tsconfig, profile,
      ...(exact === undefined ? {} : { exact }),
      ...(sources ? { sources } : {}),
      ...(sourceSuffixes ? { suffixes: sourceSuffixes } : {}),
      ...(issueMessages ? { issueMessages } : {}),
      ...(stringGuard ? { stringGuard } : {}),
    };
    const jobOutputs: JobOutput[] = [{ path: output, kind: 'folder', importedByApp: true }];
    if (issueMessages !== undefined) {
      const externalScanFiles = new Set<string>();
      if (!isInsideDirectory(output, issueMessages.output)) externalScanFiles.add(issueMessages.output);
      for (const pkgDir of issueMessages.packages) {
        const pkgScanFile = path.join(pkgDir, ISSUE_MESSAGES_FILENAME);
        if (!isInsideDirectory(output, pkgScanFile)) externalScanFiles.add(pkgScanFile);
      }
      for (const scanFile of [...externalScanFiles].sort()) {
        jobOutputs.push({ path: scanFile, kind: 'file', importedByApp: false });
      }
    }
    const facts: JobFacts = {
      id: 'model',
      // The model folder is the job's own: nothing else writes in it, and the app imports its files.
      outputs: jobOutputs,
      // Every generated model file lives under model.output; standalone scan files are tracked in outputs.
      ownedRoots: [output],
      scanRoots: [root],
      // A source may be a file that an earlier job writes, so the job reads it after that job. A source in the job's own output is its own to write.
      inputFiles: (sources ?? []).filter(source => !isInsideDirectory(output, source)),
      inputFolders: [],
      readsProgram: true,
      provides: [MODEL_BOUNDARY, CODECS_HOST],
      needs: [],
      hooks: [VALIDATOR_ENHANCER_HOOK, CODEC_DATA_HOOK],
      // A job with a list of sources reads those and no others. Otherwise a file with a model ending in a folder the job owns or has read is a source, whether or not a run has read it.
      watch: sources ? [] : [{ suffixes }],
    };
    const modelBoundary: ModelBoundaryValue = {
      root, directory, output, suffixes,
      ...(stringGuard && isRelativeSpecifier(stringGuard.module) ? { stringGuardSpecifier: stringGuard.module } : {}),
    };
    const codecsHost: CodecsHostValue = { modelsOutput: output, configDirectory: directory };
    return [{ facts, options, provided: { [MODEL_BOUNDARY]: modelBoundary, [CODECS_HOST]: codecsHost } }];
  },

  /** Collect SDK outputs from CODECS_HOST consumers and controller DTO suffixes/sources from MODEL_BOUNDARY consumers. */
  link(job, { consumers }) {
    const sdkOutputs = [...new Set((consumers[CODECS_HOST] ?? []).flatMap(consumer => consumer.outputs.filter(output => output.kind === 'folder').map(output => output.path)))].sort();
    const boundaryConsumers = consumers[MODEL_BOUNDARY] ?? [];
    const consumerSuffixes = boundaryConsumers.flatMap(consumer => (consumer.watch ?? []).flatMap(entry => entry.suffixes));
    const consumerSources = [...new Set(boundaryConsumers.flatMap(consumer => consumer.inputFiles).filter(file => isInsideDirectory(job.options.root, file)))].sort();
    const baseSuffixes = job.options.suffixes ?? DEFAULT_MODEL_SUFFIXES;
    const mergedSuffixes = [...new Set([...baseSuffixes, ...consumerSuffixes])];
    const suffixesChanged = mergedSuffixes.length !== baseSuffixes.length;
    if (!sdkOutputs.length && !suffixesChanged && !consumerSources.length) return job;
    const watch = job.options.sources ? [] : [{ suffixes: mergedSuffixes }];
    const existingBoundary = job.provided?.[MODEL_BOUNDARY];
    const updatedBoundary: ModelBoundaryValue | undefined = existingBoundary
      ? { ...existingBoundary, suffixes: mergedSuffixes }
      : undefined;
    return {
      facts: {
        ...job.facts,
        ...(sdkOutputs.length ? { inputFolders: sdkOutputs } : {}),
        watch,
      },
      options: {
        ...job.options,
        ...(sdkOutputs.length ? { sdkOutputs } : {}),
        ...(suffixesChanged ? { suffixes: mergedSuffixes } : {}),
        ...(consumerSources.length ? { extraSources: consumerSources } : {}),
      },
      ...(updatedBoundary ? { provided: { ...job.provided, [MODEL_BOUNDARY]: updatedBoundary } } : {}),
    };
  },
};
