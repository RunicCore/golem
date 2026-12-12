import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import * as ts from '@exprtlabs/golem/internal/ts';
import type {
  GolemArtifact,
  GolemProfile,
  GolemResult,
  GeneratorSession,
  HookParticipants,
  InputObserver,
} from '@exprtlabs/golem/generator-api';
import { compileGraphValidators, compiledGraphRootIds, compileLevel, type CodecSchemaClosureEntry } from '@exprtlabs/golem/internal/validation-plan';
import { compiledGraphCodecIds } from '@exprtlabs/golem/internal/validator-compiler';
import { GolemDiagnosticSeverity, compareText, isInsideDirectory, resolveProfile, type GolemDiagnostic, type ResolvedGolemProfile } from '@exprtlabs/golem/generator-api';
import { canonicalPath, displayPath } from '@exprtlabs/golem/internal/generator-support';
import { CODEC_DATA_HOOK, DEFAULT_MODEL_SUFFIXES, defaultModelOutput, MODEL_BLOCK, outsideModelsRootMessage, VALIDATOR_ENHANCER_HOOK, type CodecDataParticipant, type IssueMessagesConfig, type ModelContext, type StringGuardConfig, type ValidatorEnhancerParticipant } from './plan.js';
import type { ImportedFunction, StringGuardApplyOn } from '@exprtlabs/golem/internal/schema';
import { buildModelOwners, emitIssueMessageScanFiles } from './issue-messages-emit.js';
import { codecKeysPath } from '@exprtlabs/golem/internal/generated-paths';
import { AmbiguousUnionConversionError, ObjectUnionDiscriminatorError, reachesRecursiveNode, siblingWireWrite, type Code, type SiblingWireWrite } from '@exprtlabs/golem/internal/emitter';
import { emitCodecDeclarationTable, sharedShortNameIds } from '@exprtlabs/golem/internal/schema-graph';
import {
  analyzeSourceGraph,
  createJobAnalysis,
  deduplicateTagSchemas,
  describeJob,
  emitSource,
  validatorImports,
  codecEntriesForGraph,
  internSourceDefinitions,
  validatedShapeKeys,
  type SourceModelGraph,
} from './emit.js';
import type { SchemaGraph, SchemaNode } from '@exprtlabs/golem/internal/schema-graph';
import type { ModelSpecification } from '@exprtlabs/golem/internal/type-analysis';
import { assertModelLevelsWithinProject, collectSpecifications, countProgramModelClasses } from '@exprtlabs/golem/internal/type-analysis';
import { discoverModelManifests } from '@exprtlabs/golem/manifest';
import { loadModelManifests, sdkModelFiles } from '@exprtlabs/golem/internal/type-analysis';
import type { ManifestIndex } from '@exprtlabs/golem/internal/type-analysis';
import { golemSdks, sdkCodecsSource, sdkValidatorOperations, type GolemSdk } from './sdk-table.js';
import {
  assertAbsolute,
  assertGeneratorRoot,
  assertDistinctCompanions,
  assertNoSyntaxErrors,
  byRealPath,
  canonicalFilename,
  companionFilename,
  createOverlayProgram,
  createProgram,
  discoverModelSources as discoverModelSourcesWith,
  formatDiagnostics,
  generatedFilename,
  ignoredSharedFileWarnings,
  includedModelSources,
  programFilenames,
  isModelFileName,
  isModelSource,
  isOwnModelFile,
  isRelativeSpecifier,
  modelBoundary,
  nestedJobsOfBlock,
  portableRelativeFilename,
  projectWatchInputs,
  resolveStringGuardBinding,
  retainedProgramSession,
  type ModelBoundary,
  type ProgramInfo,
} from '@exprtlabs/golem/internal/type-analysis';

export type { ModelContext } from './plan.js';

export interface GolemModelContext extends ModelContext {
  /** The participants of the extensions that fill the hooks this job offers (`model.validatorEnhancer`, `model.codecData`), as core routes them. */
  readonly hooks?: HookParticipants;
}

export interface GolemModelResult extends GolemResult {}

export const apiVersion = 1 as const;

/** The model files below `<root>/src`, sorted: those that end in `suffixes`, which default to the model suffixes of this package. */
function discoverModelSources(root = process.cwd(), onInput?: InputObserver, suffixes: readonly string[] = DEFAULT_MODEL_SUFFIXES): string[] {
  return discoverModelSourcesWith(root, onInput, suffixes);
}

interface NormalizedContext {
  readonly root: string;
  readonly directory: string;
  readonly output: string;
  readonly sources: readonly string[] | undefined;
  readonly extraSources: readonly string[];
  readonly suffixes: readonly string[];
  readonly tsconfig: string | undefined;
  readonly profile: ResolvedGolemProfile;
  readonly exact: boolean | undefined;
  readonly issueMessages: IssueMessagesConfig | undefined;
  readonly stringGuard: StringGuardConfig | undefined;
  readonly manifestInputs: readonly string[];
  readonly sdkOutputs: readonly string[];
  readonly onInput?: InputObserver;
  readonly session?: GeneratorSession;
  readonly hooks?: HookParticipants;
}

function validateContext(context: GolemModelContext): NormalizedContext {
  const root = assertGeneratorRoot(context);
  if (!context.profile || typeof context.profile !== 'object' || Array.isArray(context.profile)) {
    throw new TypeError('context.profile is required and must be an object with validation.');
  }
  const profile = resolveProfile(context.profile);
  const output = assertAbsolute(
    context.output ?? defaultModelOutput(root),
    'context.output',
  );
  const directory = context.directory === undefined ? root : assertAbsolute(context.directory, 'context.directory');
  const sources = context.sources === undefined
    ? undefined
    : (() => {
      if (!Array.isArray(context.sources)) {
        throw new TypeError('context.sources must be an array of absolute paths.');
      }
      return context.sources.map((filename) => assertAbsolute(filename, 'context.sources entry'));
    })();
  const extraSources = context.extraSources === undefined
    ? []
    : (() => {
      if (!Array.isArray(context.extraSources)) {
        throw new TypeError('context.extraSources must be an array of absolute paths.');
      }
      return context.extraSources.map((filename) => assertAbsolute(filename, 'context.extraSources entry'));
    })();
  const manifestInputs = context.manifestInputs === undefined
    ? []
    : (() => {
      if (!Array.isArray(context.manifestInputs)) {
        throw new TypeError('context.manifestInputs must be an array of absolute paths.');
      }
      return context.manifestInputs.map((filename) => assertAbsolute(filename, 'context.manifestInputs entry'));
    })();
  const sdkOutputs = context.sdkOutputs === undefined
    ? []
    : (() => {
      if (!Array.isArray(context.sdkOutputs)) {
        throw new TypeError('context.sdkOutputs must be an array of absolute paths.');
      }
      return context.sdkOutputs.map((filename) => assertAbsolute(filename, 'context.sdkOutputs entry'));
    })();
  return {
    root,
    directory,
    output,
    sources,
    extraSources,
    suffixes: context.suffixes ?? DEFAULT_MODEL_SUFFIXES,
    tsconfig: context.tsconfig === undefined ? undefined : assertAbsolute(context.tsconfig, 'context.tsconfig'),
    profile,
    exact: context.exact,
    issueMessages: context.issueMessages === undefined ? undefined : {
      function: context.issueMessages.function,
      output: assertAbsolute(context.issueMessages.output, 'context.issueMessages.output'),
      packages: context.issueMessages.packages.map((entry) => assertAbsolute(entry, 'context.issueMessages.packages entry')),
    },
    stringGuard: context.stringGuard === undefined ? undefined : (() => {
      const sg = context.stringGuard;
      if (!sg || typeof sg !== 'object' || Array.isArray(sg)) {
        throw new TypeError('context.stringGuard must be an object with module, exportName, and applyOn.');
      }
      if (typeof sg.module !== 'string' || !sg.module.trim()) {
        throw new TypeError('context.stringGuard.module must be a nonempty string.');
      }
      if (typeof sg.exportName !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sg.exportName)) {
        throw new TypeError('context.stringGuard.exportName must be a valid JavaScript identifier.');
      }
      if (sg.applyOn !== 'ingress' && sg.applyOn !== 'both') {
        throw new TypeError(`context.stringGuard.applyOn must be "ingress" or "both"; got ${JSON.stringify(sg.applyOn)}.`);
      }
      return { module: sg.module, exportName: sg.exportName, applyOn: sg.applyOn };
    })(),
    manifestInputs,
    sdkOutputs,
    onInput: context.onInput,
    session: context.session,
    hooks: context.hooks,
  };
}

function isCodecDataParticipant(participant: unknown): participant is CodecDataParticipant {
  return typeof participant === 'function';
}

/**
 * The data that the extensions on `model.codecData` add to the codec of a node, by extension name, or undefined for none. A participant that returns
 * undefined adds no key. Each call goes through `fill.use`, so a fault in a participant stops the run with its package named.
 */
function codecDataOf(hooks: HookParticipants | undefined): ((graph: SchemaGraph, node: SchemaNode) => Record<string, unknown> | undefined) | undefined {
  const fills = hooks?.[CODEC_DATA_HOOK] ?? [];
  if (fills.length === 0) return undefined;
  return (graph, node) => {
    const data: Record<string, unknown> = {};
    for (const fill of fills) {
      const value = fill.use((participant) => {
        if (!isCodecDataParticipant(participant)) throw new TypeError(`it fills the hook "${CODEC_DATA_HOOK}" with ${typeof participant}, not a function`);
        return participant(graph, node);
      });
      if (value !== undefined) data[fill.extension] = value;
    }
    return Object.keys(data).length === 0 ? undefined : data;
  };
}

function isValidatorEnhancerParticipant(participant: unknown): participant is ValidatorEnhancerParticipant {
  return typeof participant === 'function';
}

/** The Code of the enhancer that the extension on `model.validatorEnhancer` offers, or undefined for none. Two extensions on it are a configuration error. */
function validatorEnhancerOf(hooks: HookParticipants | undefined): Code | undefined {
  const fills = hooks?.[VALIDATOR_ENHANCER_HOOK] ?? [];
  if (fills.length > 1) throw new Error(`Two extensions fill the hook "${VALIDATOR_ENHANCER_HOOK}": ${fills.map((fill) => fill.package).join(', ')}. Turn one off.`);
  return fills[0]?.use((participant) => {
    if (!isValidatorEnhancerParticipant(participant)) throw new TypeError(`it fills the hook "${VALIDATOR_ENHANCER_HOOK}" with ${typeof participant}, not a function`);
    return participant();
  });
}

/** A job without model files still watches the project, so a model file added later is seen. */
function emptyResult(info: ProgramInfo, program: ts.Program, root: string): GolemModelResult {
  const watchInputs = projectWatchInputs(info, program, [], discoverModelManifests(root));
  return { artifacts: [], manifestPaths: [], watchInputs };
}

function referencedManifestFiles(manifestIndex: ManifestIndex): string[] {
  return [...new Set([...manifestIndex.localFiles, ...manifestIndex.golemModeManifests.map(({ file }) => file)])];
}

interface SourceSchemaGraph {
  readonly graph: SourceModelGraph;
  readonly schemaGraph: SchemaGraph;
  readonly siblingWire: ReadonlyMap<string, SiblingWireWrite>;
  readonly siblingRecursion: ReadonlyMap<string, boolean>;
  /** Siblings declared by sources in the same import cycle as this one. */
  readonly cyclicSiblings: ReadonlySet<string>;
}

/** Strongly connected groups of sources, each after the groups it references. */
function sourceComponents(graphs: readonly SourceModelGraph[]): SourceModelGraph[][] {
  const bySource = new Map(graphs.map((graph) => [canonicalSourceKey(graph.source), graph] as const));
  const edges = new Map(graphs.map((graph) => [graph, [...new Set(graph.siblings
    .map((sibling) => bySource.get(canonicalSourceKey(sibling.sourceFile.fileName)))
    .filter((owner): owner is SourceModelGraph => owner !== undefined))]] as const));
  const index = new Map<SourceModelGraph, number>();
  const low = new Map<SourceModelGraph, number>();
  const stack: SourceModelGraph[] = [];
  const onStack = new Set<SourceModelGraph>();
  const components: SourceModelGraph[][] = [];
  // Tarjan's algorithm emits a component after every component it reaches.
  const connect = (graph: SourceModelGraph): void => {
    index.set(graph, index.size);
    low.set(graph, index.get(graph) ?? 0);
    stack.push(graph);
    onStack.add(graph);
    for (const next of edges.get(graph) ?? []) {
      if (!index.has(next)) {
        connect(next);
        low.set(graph, Math.min(low.get(graph) ?? 0, low.get(next) ?? 0));
      } else if (onStack.has(next)) low.set(graph, Math.min(low.get(graph) ?? 0, index.get(next) ?? 0));
    }
    if (low.get(graph) !== index.get(graph)) return;
    const component: SourceModelGraph[] = [];
    for (;;) {
      const member = stack.pop();
      if (!member) break;
      onStack.delete(member);
      component.push(member);
      if (member === graph) break;
    }
    components.push(component);
  };
  for (const graph of graphs) if (!index.has(graph)) connect(graph);
  return components;
}

function canonicalSourceKey(filename: string): string {
  return canonicalFilename(filename);
}

/**
 * The SDK's own type of each of its nodes that the SDK exports a type for, by codec id: a model has its declared type in the manifest,
 * and a recursive alias has the type of its component. A node with no exported type (an unnamed shape) is absent.
 */
function sdkOwnTypes({ manifest, file }: GolemSdk): ReadonlyMap<string, { readonly file: string; readonly name: string }> {
  const types = new Map<string, { readonly file: string; readonly name: string }>();
  for (const component of manifest.components) {
    const declared = component.type ?? manifest.models.find((model) => model.type.export === component.name)?.type;
    if (component.codecId !== undefined && declared !== undefined) types.set(component.codecId, { file: resolve(dirname(file), declared.module), name: declared.export });
  }
  return types;
}

/**
 * The planes that the nodes of an SDK graph publish, as the closure entries a model holding an SDK type reads: such a model is not
 * `sameSchema` when the SDK type has a wire form of its own, and checks the residual planes the SDK type publishes.
 */
function sdkNodeClosure(graph: SchemaGraph): readonly CodecSchemaClosureEntry[] {
  return [...graph.nodes.values()]
    .filter((node) => node.kind !== 'reference' && !node.id.startsWith('__scalar_'))
    .map((node) => ({
      codecId: node.codecId,
      modelSchema: node.modelJsonSchema,
      aliases: [node.name, node.id],
      ...(node.sameSchema ? {} : { wireSchema: node.jsonSchema }),
      ...(node.modelOnlyJsonSchema === undefined ? {} : { modelOnlySchema: node.modelOnlyJsonSchema }),
      ...(node.wireOnlyJsonSchema === undefined ? {} : { wireOnlySchema: node.wireOnlyJsonSchema }),
    }));
}

/**
 * Intern each companion's schema graph. Codec ids are fixed per group of
 * sources that reference each other, so a model has one id in its own
 * companion and in every companion that references it.
 */
function internJobSchemaGraphs(
  graphs: readonly SourceModelGraph[],
  defaultValidation: GolemProfile['validation'],
  closure: readonly CodecSchemaClosureEntry[] = [],
  stringGuard?: { readonly id: string; readonly applyOn: StringGuardApplyOn },
): SourceSchemaGraph[] {
  const codecIds = new Map<ModelSpecification, string>();
  const siblingWire = new Map<string, SiblingWireWrite>();
  // Every codec emitted elsewhere that publishes a `#wire` schema: the companions above and the manifests below.
  const wirePlanes = new Set<string>();
  // Whether each model reaches a recursive model: those emitted by this job, and those of an SDK manifest that publishes
  // it. A model with no entry counts as recursive.
  const recursion = new Map<string, boolean>();
  // Models emitted elsewhere (SDK manifests, earlier companions) that publish residual schemas.
  const residualIds = { modelOnly: new Set<string>(), wireOnly: new Set<string>() };
  for (const entry of closure) {
    const names = [entry.codecId, ...(entry.aliases ?? [])];
    if (entry.modelOnlySchema !== undefined) names.forEach((name) => residualIds.modelOnly.add(name));
    if (entry.wireOnlySchema !== undefined) names.forEach((name) => residualIds.wireOnly.add(name));
    if (entry.wireSchema !== undefined) names.forEach((name) => wirePlanes.add(name));
    if (entry.recursive !== undefined) names.forEach((name) => recursion.set(name, entry.recursive ?? true));
  }
  // An unnamed object type has one codec id for every source that holds the shape, so it validates when any source's validating model holds it.
  const validatedShapes = new Set(graphs.flatMap((graph) => [...validatedShapeKeys(graph.definitions, graph.emitted, { siblings: graph.siblings, defaultValidation })]));
  const sharedShortIds = sharedShortNameIds(graphs.flatMap((graph) => graph.emitted.map((specification) => specification.name)));
  const byGraph = new Map<SourceModelGraph, SourceSchemaGraph>();
  const idsFor = (graph: SourceModelGraph, own: ReadonlyMap<string, string>): Map<string, string> => new Map([
    ...own,
    ...graph.siblings.flatMap((sibling) => {
      const id = codecIds.get(sibling);
      return id === undefined ? [] : [[sibling.name, id] as const];
    }),
  ]);
  const record = (graph: SourceModelGraph, schemaGraph: SchemaGraph): void => {
    for (const specification of graph.emitted) {
      if (graph.siblings.includes(specification)) continue;
      const descriptor = graph.definitions[specification.name];
      const node = descriptor ? schemaGraph.nodeFor(descriptor, specification.name) : undefined;
      if (!node) continue;
      codecIds.set(specification, node.codecId);
      recursion.set(node.codecId, reachesRecursiveNode(schemaGraph, node, recursion));
      const write = siblingWireWrite(node, defaultValidation);
      if (write !== undefined) {
        siblingWire.set(node.codecId, write);
        wirePlanes.add(node.codecId);
      }
      for (const name of [node.codecId, specification.name]) {
        if (node.modelOnlyJsonSchema !== undefined) residualIds.modelOnly.add(name);
        if (node.wireOnlyJsonSchema !== undefined) residualIds.wireOnly.add(name);
      }
    }
  };
  for (const component of sourceComponents(graphs)) {
    const members = new Set(component);
    const stringGuardOptions = stringGuard === undefined
      ? {}
      : { stringGuardId: stringGuard.id, stringGuardApplyOn: stringGuard.applyOn };
    if (component.length === 1) {
      const [graph] = component;
      const schemaGraph = internSourceDefinitions(graph.definitions, graph.emitted, {
        codecIds: idsFor(graph, new Map()),
        fixedIds: sharedShortIds,
        siblings: graph.siblings,
        defaultValidation,
        validatedShapes,
        externalResidualIds: residualIds,
        externalWireIds: wirePlanes,
        ...stringGuardOptions,
      });
      record(graph, schemaGraph);
      byGraph.set(graph, { graph, schemaGraph, siblingWire, siblingRecursion: recursion, cyclicSiblings: new Set() });
      continue;
    }
    // Sources that reference each other share one id assignment for their models.
    const definitions: Record<string, (typeof graphs)[number]['definitions'][string]> = {};
    const emitted: ModelSpecification[] = [];
    const outside: ModelSpecification[] = [];
    for (const graph of component) {
      for (const specification of graph.emitted) {
        const owner = graph.siblings.includes(specification)
          ? component.find((member) => member.emitted.includes(specification) && !member.siblings.includes(specification))
          : graph;
        if (owner && members.has(owner) && owner !== graph) continue;
        if (emitted.some((item) => item.name === specification.name)) {
          if (emitted.includes(specification)) continue;
          throw new Error(`Generated model symbol collision for "${specification.name}" in ${displayPath(graph.source)}.`);
        }
        emitted.push(specification);
        if (!owner) outside.push(specification);
        definitions[specification.name] = graph.definitions[specification.name];
      }
      for (const [name, descriptor] of Object.entries(graph.definitions)) definitions[name] ??= descriptor;
    }
    const shared = internSourceDefinitions(definitions, emitted, {
      codecIds: new Map(outside.flatMap((sibling) => {
        const id = codecIds.get(sibling);
        return id === undefined ? [] : [[sibling.name, id] as const];
      })),
      fixedIds: sharedShortIds,
      siblings: outside,
      defaultValidation,
      validatedShapes,
      externalResidualIds: residualIds,
      externalWireIds: wirePlanes,
      ...stringGuardOptions,
    });
    for (const graph of component) record(graph, shared);
    for (const graph of component) {
      const own = new Map(graph.emitted
        .filter((specification) => !graph.siblings.includes(specification))
        .flatMap((specification) => {
          const id = codecIds.get(specification);
          return id === undefined ? [] : [[specification.name, id] as const];
        }));
      const schemaGraph = internSourceDefinitions(graph.definitions, graph.emitted, {
        codecIds: idsFor(graph, own),
        fixedIds: sharedShortIds,
        siblings: graph.siblings,
        defaultValidation,
        validatedShapes,
        externalResidualIds: residualIds,
        externalWireIds: wirePlanes,
        ...stringGuardOptions,
      });
      const cyclicSiblings = new Set(graph.siblings
        .filter((sibling) => component.some((member) => member !== graph
          && member.emitted.includes(sibling) && !member.siblings.includes(sibling)))
        .map((sibling) => sibling.name));
      byGraph.set(graph, { graph, schemaGraph, siblingWire, siblingRecursion: recursion, cyclicSiblings });
    }
  }
  return graphs.flatMap((graph) => {
    const entry = byGraph.get(graph);
    return entry ? [entry] : [];
  });
}

/** The diagnostics about the model `sources`, the files named in `outputs`, or the program as a whole. */
function ownDiagnostics(diagnostics: readonly ts.Diagnostic[], outputs: readonly string[], sources: readonly string[]): readonly ts.Diagnostic[] {
  const own = new Set([...sources, ...outputs].map(canonicalFilename));
  return diagnostics.filter((diagnostic) => diagnostic.fileName === undefined || own.has(canonicalFilename(diagnostic.fileName)));
}

const CODE_UNION_DISCRIMINATOR_MISSING = 'RUNM1080';
const CODE_UNION_CONVERSION_AMBIGUOUS = 'RUNM1082';

/** A union that golem cannot convert without trying its variants stops generation with its code, the model file and the fix. */
function withUnionDiscriminatorCode(source: string, emit: () => string | undefined): string | undefined {
  try {
    return emit();
  } catch (thrown) {
    if (thrown instanceof ObjectUnionDiscriminatorError) {
      throw new Error(`${displayPath(source)} ${CODE_UNION_DISCRIMINATOR_MISSING}: ${thrown.message} Give each variant a required literal property such as \`kind: 'cat'\`, and add \`& Discriminator<'kind'>\` to the union, so that golem can pick the variant from the JSON.`, { cause: thrown });
    }
    if (thrown instanceof AmbiguousUnionConversionError) {
      throw new Error(`${displayPath(source)} ${CODE_UNION_CONVERSION_AMBIGUOUS}: ${thrown.message}`, { cause: thrown });
    }
    throw thrown;
  }
}

/** Names a field type's own schema, which is compiled apart from the model that holds the field. */
const FIELD_TYPE_PLACE = 'a model field type';

/**
 * A field type's schema repeats a warning that the model holding the field already reports, so only the model's warning stays.
 * A warning only the field type carries (its model does not validate) and every error stay.
 */
function withoutRepeatedFieldTypeWarnings(diagnostics: readonly GolemDiagnostic[]): readonly GolemDiagnostic[] {
  const detail = (diagnostic: GolemDiagnostic): string => `${diagnostic.code}\0${diagnostic.message.slice(diagnostic.message.indexOf(': ') + 2)}`;
  const isFieldType = (diagnostic: GolemDiagnostic): boolean => diagnostic.message.startsWith(`${FIELD_TYPE_PLACE}: `);
  const reportedByModels = new Set(diagnostics.filter(diagnostic => !isFieldType(diagnostic)).map(detail));
  return diagnostics.filter(diagnostic => !(
    isFieldType(diagnostic) && diagnostic.severity === GolemDiagnosticSeverity.Warning && reportedByModels.has(detail(diagnostic))
  ));
}

/** A `sources` entry is a file of this job: one outside the golem.yaml folder, in node_modules or a declaration file stops generation. */
function assertListedSourceIsOwn(boundary: ModelBoundary, source: string): void {
  const real = canonicalPath(source);
  if (!isInsideDirectory(boundary.root, real)) throw new Error(outsideModelsRootMessage(real, boundary.root));
  if (!isOwnModelFile(boundary, source)) {
    throw new Error(real.split(sep).includes('node_modules')
      ? `model.sources entry ${displayPath(real)} is in node_modules. Golem does not generate models in node_modules.`
      : `model.sources entry ${displayPath(real)} is a declaration file. Golem generates models from .ts sources.`);
  }
}

export function generate(context: GolemModelContext): GolemModelResult {
  const normalized = validateContext(context);
  const listed = normalized.sources !== undefined;
  const discovered = normalized.sources === undefined
    ? discoverModelSources(normalized.root, normalized.onInput, normalized.suffixes)
    : [...normalized.sources].sort();
  if (listed && discovered.length === 0) {
    throw new Error(
      '`sources` is empty, so there is no model file to generate. '
      + 'List at least one model file in `sources`, or leave `sources` out '
      + `to use the files below ${displayPath(join(normalized.root, 'src'))} that end in ${normalized.suffixes.join(' or ')}.`,
    );
  }
  const boundary = modelBoundary(normalized.root, normalized.suffixes, { directory: normalized.directory, output: normalized.output });
  for (const source of discovered) {
    normalized.onInput?.(source);
    if (!isModelSource(source)) {
      throw new Error(`Model source must be a .ts, .mts or .cts file that golem did not generate: ${displayPath(source)}`);
    }
    if (!existsSync(source) || !statSync(source).isFile()) {
      throw new Error(`Model source does not exist: ${displayPath(source)}`);
    }
    if (listed) assertListedSourceIsOwn(boundary, source);
  }

  const extraOwnSources = normalized.extraSources.filter((source) => existsSync(source) && statSync(source).isFile() && isModelSource(source));
  for (const source of extraOwnSources) normalized.onInput?.(source);
  const initialSources = [...new Set([...discovered, ...extraOwnSources])].sort();
  const sessionRoot = normalized.tsconfig === undefined ? normalized.root : dirname(normalized.tsconfig);
  const retained = retainedProgramSession(normalized.session, sessionRoot);
  let resolvedGuardFile: string | undefined;
  let canonicalGuardFile: string | undefined;
  let programInfo: ProgramInfo;
  if (normalized.stringGuard !== undefined) {
    const guardSession = retained ?? new ts.ProgramSession({ cwd: sessionRoot, closeWhenIdle: true });
    try {
      const configPathForGuard = normalized.tsconfig === undefined
        ? ts.findConfigFile(normalized.root, (filename) => {
          normalized.onInput?.(canonicalFilename(filename));
          return ts.sys.fileExists(filename);
        }, 'tsconfig.json')
        : (normalized.onInput?.(canonicalFilename(normalized.tsconfig)), ts.sys.fileExists(normalized.tsconfig) ? normalized.tsconfig : undefined);
      const parsedConfig = configPathForGuard === undefined
        ? undefined
        : guardSession.parseConfigFile(configPathForGuard, normalized.onInput);
      const guardOptions: ts.CompilerOptions = parsedConfig?.options ?? {
        strict: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
      };
      const containingFile = join(normalized.directory, 'golem.yaml');
      const resolution = guardSession.resolveModuleName(normalized.stringGuard.module, containingFile, guardOptions);
      resolvedGuardFile = resolution.resolvedModule?.resolvedFileName;
      if (resolvedGuardFile === undefined) {
        throw new Error(`RUNM1094: model.stringGuard module ${JSON.stringify(normalized.stringGuard.module)} could not be resolved from ${displayPath(containingFile)}.`);
      }
      canonicalGuardFile = canonicalPath(resolvedGuardFile);
      if (isRelativeSpecifier(normalized.stringGuard.module)) {
        normalized.onInput?.(canonicalGuardFile);
        if (/\.d\.[cm]?ts$/i.test(canonicalGuardFile)) {
          throw new Error(`RUNM1094: relative model.stringGuard ${JSON.stringify(normalized.stringGuard.module)} (${displayPath(canonicalGuardFile)}) is not an emitted project source${configPathForGuard === undefined ? '' : ` included by ${displayPath(configPathForGuard)}`}.`);
        }
      }
      const programSources = initialSources.includes(resolvedGuardFile)
        ? initialSources
        : [...initialSources, resolvedGuardFile];
      programInfo = createProgram(
        programSources,
        normalized.root,
        normalized.onInput,
        guardSession,
        normalized.tsconfig,
        [normalized.output],
      );
    } catch (error) {
      if (retained === undefined) guardSession[Symbol.dispose]();
      throw error;
    }
  } else {
    programInfo = createProgram(
      initialSources,
      normalized.root,
      normalized.onInput,
      retained,
      normalized.tsconfig,
      [normalized.output],
    );
  }
  using program = programInfo.program;
  if (
    normalized.stringGuard !== undefined
    && canonicalGuardFile !== undefined
    && isRelativeSpecifier(normalized.stringGuard.module)
  ) {
    const effectiveConfig = programInfo.referencedConfigPath ?? programInfo.configPath;
    if (effectiveConfig !== undefined && !programInfo.projectFiles.some((file) => canonicalPath(file) === canonicalGuardFile)) {
      throw new Error(`RUNM1094: relative model.stringGuard ${JSON.stringify(normalized.stringGuard.module)} (${displayPath(canonicalGuardFile)}) is not an emitted project source included by ${displayPath(effectiveConfig)}.`);
    }
  }
  // The program holds the files the tsconfig includes and the files they import. A model file is the job's own only when its
  // real path is inside the golem.yaml folder and it is not a declaration file; any other model file, whether a shared folder, a linked
  // workspace package or an installed package holds it, is shared: its aliases are models of this app.
  const programModelFiles = byRealPath(includedModelSources(programFilenames(program), normalized.suffixes));
  const candidates = listed || programInfo.configPath === undefined
    ? initialSources
    : [...new Set([...initialSources, ...programModelFiles])].sort();
  const ownCandidates = candidates.filter((source) => isOwnModelFile(boundary, source));
  const nested = nestedJobsOfBlock(MODEL_BLOCK, boundary.root, canonicalPath(normalized.directory), ownCandidates, normalized.onInput);
  if (nested.length > 0) {
    throw new Error(`RUNM1077: ${nested.map(displayPath).join(', ')} ${nested.length === 1 ? 'declares' : 'declare'} a model block below the golem.yaml folder ${displayPath(boundary.root)}, where the model block of ${displayPath(join(normalized.directory, 'golem.yaml'))} already generates the same model files. Two blocks would write one generated file. Remove the model block from ${nested.length === 1 ? 'its golem.yaml' : 'each golem.yaml'}, or move the folder out of the golem.yaml folder.`);
  }
  const sharedModelFiles = programModelFiles.filter((source) => !isOwnModelFile(boundary, source));
  // The manifests are read when a decision needs them: a shared file may be an SDK file, and a job that has models emits against them.
  // A job that generates nothing reads none.
  let loaded: ManifestIndex | undefined;
  const manifests = (): ManifestIndex => loaded ??= loadModelManifests(
    normalized.root,
    programInfo,
    normalized.manifestInputs,
    normalized.profile,
    normalized.onInput,
  );
  // An app with no model file still writes the validators and the codecs file of an SDK of mode golem: nothing else writes them.
  const hasGolemSdks = (): boolean => normalized.sdkOutputs.length > 0 && manifests().golemModeManifests.length > 0;
  // A job with no model file of its own still generates the shared models its program holds.
  if (ownCandidates.length === 0 && sharedModelFiles.length === 0 && !hasGolemSdks()) {
    return emptyResult(programInfo, program, normalized.root);
  }
  // A model file that an SDK manifest lists stays an SDK file: the SDK's generated code serves it.
  const sdkFiles = sharedModelFiles.length === 0 ? new Set<string>() : sdkModelFiles(manifests());
  const sharedCandidates = sharedModelFiles.filter((source) => !sdkFiles.has(canonicalPath(source)));
  assertNoSyntaxErrors(program, [...ownCandidates, ...sharedCandidates]);
  const { checker, specifications } = collectSpecifications(program, [...ownCandidates, ...sharedCandidates], normalized.exact, (file) => companionFilename(boundary, file));
  assertModelLevelsWithinProject(specifications, normalized.profile.validation);
  // A discovered file with no IModel or IObject alias is not a model file: it is skipped, and so is its companion.
  // A file that `model.sources` names must have one.
  const withModels = new Set(specifications.map((specification) => canonicalFilename(specification.sourceFile.fileName)));
  const listedSet = new Set((normalized.sources ?? []).map(canonicalFilename));
  const ownSources = ownCandidates.filter((source) => withModels.has(canonicalFilename(source)) || listedSet.has(canonicalFilename(source)));
  // A shared model file of the program is a source of the job: this app writes its companion in model.output.
  const sharedSources = sharedCandidates.filter((source) => withModels.has(canonicalFilename(source)));
  const sources = [...ownSources, ...sharedSources];
  if (sources.length === 0 && !hasGolemSdks()) {
    return emptyResult(programInfo, program, normalized.root);
  }
  const manifestIndex = manifests();
  assertDistinctCompanions(boundary, sources);
  const companionOf = (source: string): string => companionFilename(boundary, source);
  // Golem uses no golem.yaml and no generated file of a shared package: it reports each one once and goes on without it.
  const ignoredWarnings = ignoredSharedFileWarnings(
    sharedSources.map(canonicalPath),
    normalized.directory,
    normalized.onInput,
  );
  const tsconfigDirectory = programInfo.configPath === undefined ? normalized.root : dirname(programInfo.configPath);
  const unmodeled = ownSources.find((source) => !withModels.has(canonicalFilename(source)));
  const noModels = (): Error => new Error(`No exported IModel<...> type aliases were found${unmodeled === undefined ? '' : ` in ${displayPath(unmodeled)}`}.`);
  if (specifications.length === 0 && !hasGolemSdks()) {
    const diagnostics = ownDiagnostics(ts.getPreEmitDiagnostics(programInfo.program), sources.map(companionOf), sources);
    if (diagnostics.length > 0) throw new Error(formatDiagnostics(diagnostics));
    throw noModels();
  }
  if (unmodeled !== undefined) throw noModels();

  // Analyze the complete job before emitting companions. Each model is
  // described once; a companion emits code only for its own models and
  // references IModel models of other sources by codec id.
  const job = createJobAnalysis(
    checker,
    specifications,
    manifestIndex,
    normalized.profile,
    sources,
    (file) => program.isSourceFileDefaultLibrary(file),
    () => program.getSourceFiles().filter((file) => !program.isSourceFileDefaultLibrary(file)),
    normalized.root,
    (filename) => program.getSourceFile(filename),
    boundary,
  );
  describeJob(job, specifications);
  const graphs = sources
    .map((source) => analyzeSourceGraph(
      source,
      companionOf(source),
      specifications,
      normalized.profile,
      normalized.root,
      job,
    ))
    .filter((graph): graph is NonNullable<typeof graph> => graph !== undefined);
  const validatorsOutput = join(normalized.output, 'models.validators.generated.ts');
  let stringGuardBinding: ImportedFunction | undefined;
  if (normalized.stringGuard !== undefined && resolvedGuardFile !== undefined) {
    const guardSourceFile = program.getSourceFile(resolvedGuardFile)
      ?? (canonicalGuardFile === undefined ? undefined : program.getSourceFile(canonicalGuardFile));
    if (!guardSourceFile) {
      throw new Error(`RUNM1094: model.stringGuard module ${JSON.stringify(normalized.stringGuard.module)} could not be loaded by TypeScript.`);
    }
    const modelSourceSet = new Set(sources.map(canonicalFilename));
    stringGuardBinding = resolveStringGuardBinding({
      checker,
      sourceFile: guardSourceFile,
      moduleSpecifier: normalized.stringGuard.module,
      exportName: normalized.stringGuard.exportName,
      identityRoot: normalized.root,
      importer: validatorsOutput,
      isModelSource: (filename) => modelSourceSet.has(canonicalFilename(filename))
        || (isModelFileName(boundary, filename) && isOwnModelFile(boundary, filename)),
    });
  }
  const watchSources = canonicalGuardFile !== undefined && normalized.stringGuard !== undefined && isRelativeSpecifier(normalized.stringGuard.module)
    ? [...sources, canonicalGuardFile]
    : sources;
  // An SDK in golem mode writes no validators: its types are nodes of this job's graphs, compiled with the models in one set.
  const sdks = golemSdks(manifestIndex, normalized);
  const anyDeclValidation = normalized.profile.validation !== false
    && graphs.some((graph) => graph.emitted.some((specification) => specification.validation !== false));
  const activeStringGuard = anyDeclValidation && stringGuardBinding !== undefined && normalized.stringGuard !== undefined
    ? { id: stringGuardBinding.id, applyOn: normalized.stringGuard.applyOn }
    : undefined;
  const graphSchemaPairs = internJobSchemaGraphs(
    graphs,
    normalized.profile.validation,
    [...sdks.flatMap(({ graph }) => sdkNodeClosure(graph))],
    activeStringGuard,
  );
  const schemaGraphs = [...graphSchemaPairs.map(({ schemaGraph }) => schemaGraph), ...sdks.map(({ graph }) => graph)];
  const schemaEntries = deduplicateTagSchemas(
    graphs.flatMap((graph) => graph.schemas)
      .sort((left, right) => compareText(left.key, right.key)),
  );
  const ownSchemaIds = compiledGraphRootIds(schemaGraphs, normalized.profile.validation);
  const compiledCodecIds = compiledGraphCodecIds(schemaGraphs, normalized.profile.validation);
  const modelOwners = normalized.issueMessages === undefined
    ? undefined
    : buildModelOwners(graphSchemaPairs, compiledCodecIds);
  const tagSchemaIds = new Set(schemaEntries.map((compilation) => compilation.id));
  // A model never validates above its project, so a project that does not validate has no validators: its SDKs have no operation roots.
  // A project whose models all stay off has no codec that calls a validator, so it writes no file.
  const sdkOperations = normalized.profile.validation !== false ? sdkValidatorOperations(sdks) : [];
  // The module holds the validators of the validating models and the SDK operations. Without such a root the tag schemas
  // are compiled for their diagnostics alone: no codec calls a validator, so no module is written or imported.
  const holdsValidators = ownSchemaIds.size > 0 || sdkOperations.length > 0;
  const compiledValidators = holdsValidators || tagSchemaIds.size > 0
    ? compileGraphValidators(
      {
        graphs: schemaGraphs,
        defaultValidation: normalized.profile.validation,
        additionalSchemas: Object.fromEntries(schemaEntries.map((compilation) => [compilation.id, compilation.schema])),
        operations: sdkOperations,
      },
      {
        owner: '@exprtlabs/golem-model',
        unknownFormats: normalized.profile.unknownFormats,
        level: compileLevel(normalized.profile.validation),
        validations: validatorImports(graphs, normalized.profile, validatorsOutput, anyDeclValidation ? stringGuardBinding : undefined),
        documentName: 'the model schemas',
        // A tag schema is compiled for its diagnostics only: no codec calls its validator, so the module holds none.
        emitRoots: new Set([
          ...ownSchemaIds,
          ...sdkOperations.flatMap((operation) => Object.keys(operation.roots)),
        ]),
        locate: (resource) => resource.startsWith('golem:model-tag:') ? { where: FIELD_TYPE_PLACE } : undefined,
        ...(modelOwners === undefined ? {} : { modelOwners }),
      },
    )
    : undefined;
  const validators = holdsValidators ? compiledValidators : undefined;
  const validatorDiagnostics = withoutRepeatedFieldTypeWarnings(compiledValidators?.diagnostics ?? []);
  if (validatorDiagnostics.some((diagnostic) => diagnostic.severity === GolemDiagnosticSeverity.Error)) {
    // Nothing is written: the model files import the validators this job could not compile.
    return {
      artifacts: [],
      manifestPaths: [],
      watchInputs: projectWatchInputs(programInfo, programInfo.program, watchSources, referencedManifestFiles(manifestIndex)),
      diagnostics: [...ignoredWarnings, ...validatorDiagnostics],
    };
  }
  const artifacts: GolemArtifact[] = [];
  if (validators) {
    artifacts.push({ path: validatorsOutput, content: validators.source });
  }
  const scanArtifacts = normalized.issueMessages === undefined
    ? []
    : emitIssueMessageScanFiles({
      config: normalized.issueMessages,
      ir: validators?.ir,
      pairs: graphSchemaPairs,
      compiledCodecIds,
    });
  artifacts.push(...scanArtifacts);
  // The file an SDK of mode golem imports for its codecs; the openapi job wrote the import and the models job owns the file.
  for (const sdk of sdks) {
    artifacts.push({ path: sdk.codecsFile, content: sdkCodecsSource(sdk, validators && { file: validatorsOutput, compiled: validators }, normalized.profile) });
  }
  const codecData = codecDataOf(normalized.hooks);
  const validatorEnhancer = validatorEnhancerOf(normalized.hooks);
  const programModelClasses = countProgramModelClasses(program, checker, specifications);
  for (const { graph, schemaGraph, siblingWire, siblingRecursion, cyclicSiblings } of graphSchemaPairs) {
    const { source, output } = graph;
    const content = withUnionDiscriminatorCode(source, () => emitSource(
      source,
      output,
      checker,
      specifications,
      normalized.profile,
      graph,
      schemaGraph,
      { siblingWire, siblingRecursion, cyclicSiblings },
      {
        ...(validators ? { validators: { module: validatorsOutput, exports: validators.exports, fastExports: validators.fastExports, passExports: validators.passExports } } : {}),
        sdkCodecs: sdks.map((sdk) => ({ file: sdk.codecsFile, graph: sdk.graph, types: sdkOwnTypes(sdk) })),
        programModelClasses,
        root: tsconfigDirectory,
      },
      codecData,
      validatorEnhancer,
    ));
    if (content !== undefined) artifacts.push({ path: output, content });
  }
  // The keys name each source by its path from the tsconfig's directory, which is the root a rewrite resolves files from.
  // Both sides use real paths, so a file reached through a folder link has one key.
  const codecEntries = graphSchemaPairs.flatMap(({ graph, schemaGraph }) => codecEntriesForGraph(graph, schemaGraph, checker, specifications)
    .map((entry) => ({ ...entry, source: portableRelativeFilename(canonicalPath(resolve(graph.identityRoot, entry.source)), canonicalPath(tsconfigDirectory)) })));
  if (codecEntries.length > 0) {
    artifacts.push({
      path: codecKeysPath(normalized.directory),
      content: emitCodecDeclarationTable(codecEntries),
    });
  }

  const ownedCompanions = new Set(sources.map((source) => canonicalFilename(companionOf(source))));
  const outputPrefix = `${canonicalFilename(normalized.output)}${sep}`;
  const scanOutputs = new Set(scanArtifacts.map((artifact) => canonicalFilename(artifact.path)));
  // Every generated model file lives inside normalized.output; scan files may live at a configured output path.
  const ownsCompanion = (companion: string): boolean => ownedCompanions.has(companion)
    || companion.startsWith(outputPrefix)
    || scanOutputs.has(companion);
  using prospective = createOverlayProgram(
    programInfo,
    sources,
    artifacts,
    normalized.onInput,
    ownsCompanion,
  );
  // The write gate: an error in a model source or in what this job writes. Any other handwritten file is the compiler's to report.
  // Generated files in model.output (default .golem/models) may live outside a user's tsconfig rootDir (for example "src"); golem build emits them under outDir/__golem__/models.
  const isGeneratedRootDirNoise = (diagnostic: ts.Diagnostic): boolean => diagnostic.code === 6059
    && ((diagnostic.fileName !== undefined && (canonicalFilename(diagnostic.fileName).startsWith(outputPrefix) || scanOutputs.has(canonicalFilename(diagnostic.fileName))))
      || (diagnostic.text?.includes(normalized.output) ?? false));
  const diagnostics = ownDiagnostics(ts.getPreEmitDiagnostics(prospective), artifacts.map((artifact) => artifact.path).concat(sources.map(companionOf)), sources)
    .filter((diagnostic) => !isGeneratedRootDirNoise(diagnostic));
  if (diagnostics.length > 0) throw new Error(formatDiagnostics(diagnostics));

  return {
    artifacts,
    // Model generation consumes SDK manifests; it does not own or emit them.
    manifestPaths: [],
    watchInputs: projectWatchInputs(
      programInfo,
      prospective,
      watchSources,
      referencedManifestFiles(manifestIndex),
    ),
    ...(ignoredWarnings.length + validatorDiagnostics.length > 0 ? { diagnostics: [...ignoredWarnings, ...validatorDiagnostics] } : {}),
  };
}

export {
  discoverModelSources,
  generatedFilename,
  isModelSource,
};

export { discoverModelManifests } from '@exprtlabs/golem/manifest';
