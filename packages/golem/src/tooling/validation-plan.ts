import { lowerDiscriminatorMappings } from '../discriminator-mapping.js';
import { canonicalSchemaKey } from './canonical-schema-key.js';
import { compareText, isRecord, type GolemDiagnostic, type GolemProfile } from './generator-core.js';
import type { SchemaGraph } from './schema-graph.js';
import type { JsonSchema } from './schema.js';
import { compile, compileDescriptors, compileSplit, compiledGraphCodecIds, type CompileResult, type IrModule } from './validator-compiler/index.js';
import {
  buildCodecAliasIndex,
  localDefinitionName,
  ownedGraphDefinitions,
  rewriteSchemaReferences,
  synthesizeGuardedModelSchemas,
  withoutKey,
  type GraphDefinitionTarget,
} from './validator-compiler/codec-resolve.js';
import type { CompileInput, CompileOptions, SchemaPlace } from './validator-compiler/options.js';

export type { SchemaPlace };
export { localDefinitionName };

/** Schema data copied from a generated-model manifest, so a job closes over the models it references. */
export interface CodecSchemaClosureEntry {
  readonly codecId: string;
  readonly modelSchema: JsonSchema;
  readonly wireSchema?: JsonSchema;
  /** What parse checks after decoding (`codecId#model-only`). */
  readonly modelOnlySchema?: JsonSchema;
  /** What stringify checks after encoding (`codecId#wire-only`). */
  readonly wireOnlySchema?: JsonSchema;
  readonly aliases?: readonly string[];
  /** Whether the model reaches a recursive model. An entry without it counts as recursive. */
  readonly recursive?: boolean;
}

export interface CodecValidationPlan {
  readonly schemas: Readonly<Record<string, object | boolean>>;
  readonly references: readonly string[];
  /** Ids of the schemas built from the graphs, as opposed to manifest closure and tag schemas. */
  readonly ownSchemas: readonly string[];
  /** The model name behind each own schema id, with its `#wire`, `#model-only` and `#wire-only` forms. */
  readonly modelNames: Readonly<Record<string, string>>;
}

/** The level a validators module compiles at: a sanity project checks the shape only, any other writes one module that can check everything. */
export function compileLevel(validation: GolemProfile['validation']): 'full' | 'sanity' {
  return validation === 'sanity' ? 'sanity' : 'full';
}

/** Canonical identity view for comparison only; executable input is unchanged. */
function schemaIdentityView(
  value: object | boolean,
  preferredDefinitions: ReadonlyMap<string, GraphDefinitionTarget> | undefined,
): object | boolean {
  const owned = ownedGraphDefinitions(value, preferredDefinitions);
  if (owned.size === 0 || !isRecord(value)) return value;
  const definitions = Reflect.get(value, '$defs');
  if (!isRecord(definitions)) return value;
  const normalizedDefinitions = Object.create(null) as Record<string, unknown>;
  for (const [name, definition] of Object.entries(definitions)) {
    const target = owned.get(name);
    normalizedDefinitions[name] = target ? { $ref: target.reference } : definition;
  }
  const normalized = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(value)) {
    normalized[key] = key === '$defs' ? normalizedDefinitions : child;
  }
  return normalized;
}

function schemaWithId(schema: JsonSchema, id: string): object | boolean {
  if (typeof schema === 'boolean') return schema ? { $id: id } : { $id: id, not: true };
  if (schema.$id !== undefined && schema.$id !== id) {
    throw new TypeError(
      `Schema identity ${JSON.stringify(schema.$id)} conflicts with codec identity ${JSON.stringify(id)}.`,
    );
  }
  return { ...schema, $id: id };
}

/**
 * Build the complete data-only schema set for generated object codecs.
 * Generated-model placeholder refs are resolved while generation still has
 * graph and manifest identity; the emitted runtime never discovers schemas.
 */
export function buildCodecValidationPlan(
  graphOrGraphs: SchemaGraph | readonly SchemaGraph[],
  externalCodecs: readonly CodecSchemaClosureEntry[] = [],
  additionalSchemas: Readonly<Record<string, JsonSchema>> = {},
  /** The level of a node that does not choose: the profile's `validation`. */
  defaultValidation: GolemProfile['validation'] = true,
): CodecValidationPlan {
  const graphs = Array.isArray(graphOrGraphs) ? graphOrGraphs : [graphOrGraphs];
  const index = buildCodecAliasIndex(graphs, defaultValidation, externalCodecs);
  const {
    entries: nodes,
    compiledIds: compiled,
    globalAliases: aliases,
    localAliases,
    localModelDefinitions,
    localWireDefinitions,
  } = index;

  const schemas: Record<string, object | boolean> = Object.create(null) as Record<string, object | boolean>;
  const schemaAliases = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>();
  const schemaDefinitions = new Map<string, ReadonlyMap<string, GraphDefinitionTarget>>();
  const addSchema = (
    id: string,
    schema: JsonSchema,
    preferredAliases?: ReadonlyMap<string, ReadonlySet<string>>,
    preferredDefinitions?: ReadonlyMap<string, GraphDefinitionTarget>,
  ): void => {
    const withId = schemaWithId(schema, id);
    const previous = schemas[id];
    if (previous !== undefined) {
      if (canonicalSchemaKey(schemaIdentityView(previous, schemaDefinitions.get(id)))
        !== canonicalSchemaKey(schemaIdentityView(withId, preferredDefinitions))) {
        throw new TypeError(`Conflicting schema identity ${JSON.stringify(id)}.`);
      }
      // Keep the first schema paired with the definition context recorded for
      // it above. Replacing only the payload would leave that context attached
      // to a different schema representation on later candidates.
      return;
    }
    schemas[id] = withId;
    if (preferredAliases && !schemaAliases.has(id)) schemaAliases.set(id, preferredAliases);
    if (preferredDefinitions && !schemaDefinitions.has(id)) schemaDefinitions.set(id, preferredDefinitions);
  };
  const ownSchemas = new Set<string>();
  const modelNames: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const { graph, node } of nodes) {
    if (node.kind === 'reference' || !compiled.has(node.codecId)) continue;
    const own = (id: string): void => {
      ownSchemas.add(id);
      modelNames[id] = node.name;
    };
    own(node.codecId);
    if (!node.sameSchema) own(`${node.codecId}#wire`);
    if (node.modelOnlyJsonSchema !== undefined) own(`${node.codecId}#model-only`);
    if (node.wireOnlyJsonSchema !== undefined) own(`${node.codecId}#wire-only`);
    const graphAliases = localAliases.get(graph);
    addSchema(
      node.codecId,
      node.modelJsonSchema ?? node.jsonSchema,
      graphAliases,
      localModelDefinitions.get(graph),
    );
    if (!node.sameSchema) {
      addSchema(
        `${node.codecId}#wire`,
        node.jsonSchema,
        graphAliases,
        localWireDefinitions.get(graph),
      );
    }
    // Residual schemas reference other models only by generated-model id; no local $defs.
    if (node.modelOnlyJsonSchema !== undefined) addSchema(`${node.codecId}#model-only`, node.modelOnlyJsonSchema, graphAliases);
    if (node.wireOnlyJsonSchema !== undefined) addSchema(`${node.codecId}#wire-only`, node.wireOnlyJsonSchema, graphAliases);
  }
  for (const codec of externalCodecs) {
    addSchema(codec.codecId, codec.modelSchema);
    if (codec.wireSchema !== undefined
      && canonicalSchemaKey(codec.modelSchema) !== canonicalSchemaKey(codec.wireSchema)) {
      addSchema(`${codec.codecId}#wire`, codec.wireSchema);
    }
    if (codec.modelOnlySchema !== undefined) addSchema(`${codec.codecId}#model-only`, codec.modelOnlySchema);
    if (codec.wireOnlySchema !== undefined) addSchema(`${codec.codecId}#wire-only`, codec.wireOnlySchema);
  }
  for (const [id, schema] of Object.entries(additionalSchemas).sort(([left], [right]) => compareText(left, right))) {
    addSchema(id, schema);
  }

  const synthesized = synthesizeGuardedModelSchemas(
    Object.entries(schemas).map(([id, schema]) => ({
      schema,
      graph: index.compiledNodes.get(id.includes('#') ? id.slice(0, id.indexOf('#')) : id)?.graph,
    })),
    index,
    graphs,
  );
  for (const [id, entry] of synthesized) {
    ownSchemas.add(id);
    modelNames[id] = entry.node.name;
    addSchema(id, entry.schema, localAliases.get(entry.graph));
  }

  const hasSchema = (id: string): boolean => Object.hasOwn(schemas, id);
  for (const id of Object.keys(schemas)) {
    schemas[id] = rewriteSchemaReferences(schemas[id], {
      hasSchema,
      preferredAliases: schemaAliases.get(id),
      globalAliases: aliases,
      preferredDefinitions: schemaDefinitions.get(id),
      wire: id.endsWith('#wire') || id.endsWith('#wire-only') || id.endsWith('#wire-unguarded'),
      throwOnCycle: true,
    }) as object | boolean;
  }
  return { schemas, references: Object.keys(schemas).sort(), ownSchemas: [...ownSchemas].sort(), modelNames };
}

function withoutOwnId(schema: unknown, id: string): unknown {
  return isRecord(schema) && schema.$id === id ? withoutKey(schema, '$id') : schema;
}

export interface PlanValidatorsOptions {
  /** The package that writes the file: its name opens the file's ownership header. */
  readonly owner: string;
  readonly unknownFormats: 'warn' | 'error';
  /** What the module checks (see `compileLevel`); every check by default. */
  readonly level?: 'full' | 'sanity';
  /** The roots the module exports (see `CompileOptions.emitRoots`); every root by default. */
  readonly emitRoots?: ReadonlySet<string>;
  /** The user validation functions the schemas name, with import paths relative to the validators file. */
  readonly validations?: CompileInput['validations'];
  /** Named in each diagnostic message that `locate` does not place. */
  readonly documentName: string;
  /** Maps a schema resource and a JSON Pointer inside it to the place the user knows. */
  readonly locate?: CompileOptions['locate'];
  /** Maps a model name to the place the user knows; a model is named by default. A model schema adds its own structure, so no pointer inside it is a place. */
  readonly locateModel?: (name: string) => SchemaPlace;
  /** Where the module imports its runtime values and their types from (see `CompileOptions.specifiers`); the package's own entries by default. */
  readonly specifiers?: CompileOptions['specifiers'];
  /** Optional root schema id -> declared model name map for `model.issueMessages` owner stamping. */
  readonly modelOwners?: Readonly<Record<string, string>>;
}

export interface PlanValidators {
  /** The validators module (TypeScript), empty when a diagnostic is an error. */
  readonly source: string;
  /** The name each root is exported under, by root name; see `CompileResult.exports`. */
  readonly exports: ReadonlyMap<string, string>;
  /** The name each model plan root's fast check is exported under, for the roots that have one; see `CompileResult.fastExports`. */
  readonly fastExports: ReadonlyMap<string, string>;
  /** The names each model plan root's structure check and predicates-only pass are exported under, for the roots that have them; see `CompileResult.passExports`. */
  readonly passExports: CompileResult['passExports'];
  readonly diagnostics: readonly GolemDiagnostic[];
  /** Lowered IR module, when compilation succeeded. */
  readonly ir?: IrModule;
}

/** Compiles `roots` and `resources` to one validators module (TypeScript). */
function compileValidatorRoots(
  roots: ReadonlyMap<string, unknown>,
  resources: ReadonlyMap<string, unknown>,
  options: PlanValidatorsOptions,
  fastRoots: ReadonlySet<string>,
): PlanValidators {
  const { source, exports, fastExports, passExports, diagnostics, ir } = compile(
    {
      roots,
      ...(resources.size === 0 ? {} : { resources }),
      ...(options.validations === undefined ? {} : { validations: options.validations }),
    },
    {
      unknownFormats: options.unknownFormats,
      documentName: options.documentName,
      language: 'ts',
      fastPath: fastRoots,
      ...(options.level === undefined ? {} : { level: options.level }),
      ...(options.emitRoots === undefined ? {} : { emitRoots: options.emitRoots }),
      ...(options.locate === undefined ? {} : { locate: options.locate }),
      ...(options.specifiers === undefined ? {} : { specifiers: options.specifiers }),
      ...(options.modelOwners === undefined ? {} : { modelOwners: options.modelOwners }),
    },
  );
  const banner = `/* Generated by ${options.owner}. Do not edit. */\n`;
  return {
    source: source === '' ? '' : `${banner}${source}`,
    exports,
    fastExports,
    passExports,
    diagnostics,
    ...(ir === undefined ? {} : { ir }),
  };
}

/**
 * The roots that compile a plan: each schema under its plan id. A root's own `$id` (the id again, `#wire` fragment
 * included) would move the base URI of the root's local `$ref`s onto the model root of the same codec, so the
 * compiler does not see it.
 */
function planValidationRoots(plan: CodecValidationPlan): ReadonlyMap<string, unknown> {
  return new Map(Object.entries(plan.schemas).map(([id, schema]) => [id, withoutOwnId(lowerDiscriminatorMappings(schema), id)] as const));
}

/** Compile every schema of the plan to one validators module; each id of the plan is a root name of the result's `exports`. */
export function compilePlanValidators(plan: CodecValidationPlan, options: PlanValidatorsOptions): PlanValidators {
  const locateModel = options.locateModel ?? ((name: string): SchemaPlace => ({ where: `model ${name}` }));
  const roots = planValidationRoots(plan);
  // The codecs of the plan's own models answer a valid value with the fast check; tag and closure roots get none, as no codec asserts them.
  return compileValidatorRoots(roots, new Map(), {
    ...options,
    locate: (resource, pointer) => {
      const name = plan.modelNames[resource];
      return name === undefined ? options.locate?.(resource, pointer) : locateModel(name);
    },
  }, new Set(plan.ownSchemas));
}

/** The diagnostics without repeats: one schema that several compilations reach reports once. */
export function uniqueDiagnostics(diagnostics: readonly GolemDiagnostic[]): readonly GolemDiagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter(diagnostic => {
    const key = `${diagnostic.code}\0${diagnostic.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface SdkValidatorsInput {
  /** The validation plan of every model of the SDK, in one graph. */
  readonly plan?: CodecValidationPlan;
  /**
   * Each operation's roots, one for the input and one for each response, by root name, and the schemas those reach
   * only through `$ref`, by name; a resource keeps its `$id`. A resource that several operations hold must be the
   * same schema in each.
   */
  readonly operations: readonly {
    readonly roots: Readonly<Record<string, unknown>>;
    readonly resources: Readonly<Record<string, unknown>>;
  }[];
}

export interface SplitSdkValidatorsInput {
  /** The validation plan of every model of the SDK, in one graph. */
  readonly plan?: CodecValidationPlan;
  /**
   * Each named operation's roots and resources; each operation's roots compile into its own chunk
   * while model plan roots and shared helpers compile into the shared chunk.
   */
  readonly operations: readonly {
    readonly name: string;
    readonly roots: Readonly<Record<string, unknown>>;
    readonly resources: Readonly<Record<string, unknown>>;
  }[];
}

export interface SplitPlanValidators {
  /** The shared validators module (TypeScript), empty when no root or helper belongs to shared or on error. */
  readonly shared: string;
  /** Per-operation validators modules (TypeScript), keyed by operation name. */
  readonly chunks: ReadonlyMap<string, string>;
  /** Which chunk each root is exported from (`'_shared'` or operation name). */
  readonly rootChunks: ReadonlyMap<string, string>;
  /** The name each root is exported under, by root name; see `CompileResult.exports`. */
  readonly exports: ReadonlyMap<string, string>;
  /** The name each model plan root's fast check is exported under, for the roots that have one; see `CompileResult.fastExports`. */
  readonly fastExports: ReadonlyMap<string, string>;
  /** The names each model plan root's structure check and predicates-only pass are exported under, for the roots that have them; see `CompileResult.passExports`. */
  readonly passExports: CompileResult['passExports'];
  readonly diagnostics: readonly GolemDiagnostic[];
}

function sameSchema(first: unknown, second: unknown): boolean {
  return first === second || canonicalSchemaKey(first) === canonicalSchemaKey(second);
}

function collectSdkValidatorSchemas(input: SdkValidatorsInput): { readonly roots: Map<string, unknown>; readonly resources: Map<string, unknown> } {
  const roots = new Map<string, unknown>(input.plan ? planValidationRoots(input.plan) : []);
  // A schema that several operations share is lowered once, so the comparison below finds it the same object.
  const loweredSchemas = new Map<unknown, unknown>();
  const lowerOnce = (schema: unknown): unknown => {
    if (!loweredSchemas.has(schema)) loweredSchemas.set(schema, lowerDiscriminatorMappings(schema));
    return loweredSchemas.get(schema);
  };
  const lowered = (schemas: Readonly<Record<string, unknown>>): Map<string, unknown> =>
    new Map(Object.entries(schemas).map(([name, schema]) => [name, lowerOnce(schema)] as const));
  const resources = new Map<string, unknown>();
  for (const operation of input.operations) {
    for (const [name, root] of lowered(operation.roots)) {
      if (roots.has(name)) throw new Error(`Cannot compile the SDK validators: the operation root ${JSON.stringify(name)} has the name of another root.`);
      roots.set(name, root);
    }
    for (const [name, resource] of lowered(operation.resources)) {
      if (resources.has(name) && !sameSchema(resources.get(name), resource)) {
        throw new Error(`Cannot compile the SDK validators: two operations give the resource ${JSON.stringify(name)} different schemas.`);
      }
      resources.set(name, resource);
    }
  }
  for (const name of resources.keys()) {
    if (roots.has(name)) throw new Error(`Cannot compile the SDK validators: the resource ${JSON.stringify(name)} has the name of a root.`);
  }
  return { roots, resources };
}

/**
 * Compile the roots of every model and every operation of an SDK to one validators module. A root name belongs to
 * one schema: a name that an operation root and a model root both take, or that two operations' resources take with
 * different schemas, is an error rather than a silent rename. Roots whose names only become the same identifier are
 * told apart by the compiler (`CompileResult.exports`). Every check is written once across the models and the
 * operations.
 */
export function compileSdkValidators(input: SdkValidatorsInput, options: PlanValidatorsOptions): PlanValidators {
  const { roots, resources } = collectSdkValidatorSchemas(input);
  const locateModel = options.locateModel ?? ((name: string): SchemaPlace => ({ where: `model ${name}` }));
  // The plan's own model roots get fast checks; the operation validators do not.
  return compileValidatorRoots(roots, resources, {
    ...options,
    locate: (resource, pointer) => {
      const name = input.plan?.modelNames[resource];
      return name === undefined ? options.locate?.(resource, pointer) : locateModel(name);
    },
  }, new Set(input.plan?.ownSchemas ?? []));
}

/**
 * Compile the roots of every model and every named operation of an SDK into a shared validators module
 * (`_shared`) plus one tree-shakable validators module per operation.
 */
export function compileSplitSdkValidators(
  input: SplitSdkValidatorsInput,
  options: PlanValidatorsOptions & { readonly sharedModuleSpecifier?: string },
): SplitPlanValidators {
  const { roots, resources } = collectSdkValidatorSchemas(input);
  const chunkMap = new Map<string, Set<string>>();
  for (const operation of input.operations) {
    let names = chunkMap.get(operation.name);
    if (names === undefined) {
      names = new Set();
      chunkMap.set(operation.name, names);
    }
    for (const name of Object.keys(operation.roots)) names.add(name);
  }
  const locateModel = options.locateModel ?? ((name: string): SchemaPlace => ({ where: `model ${name}` }));
  const { shared, chunks, rootChunks, exports, fastExports, passExports, diagnostics } = compileSplit(
    {
      roots,
      ...(resources.size === 0 ? {} : { resources }),
      ...(options.validations === undefined ? {} : { validations: options.validations }),
    },
    chunkMap,
    {
      unknownFormats: options.unknownFormats,
      documentName: options.documentName,
      language: 'ts',
      fastPath: new Set(input.plan?.ownSchemas ?? []),
      sharedModuleSpecifier: options.sharedModuleSpecifier ?? './_shared.generated.js',
      ...(options.level === undefined ? {} : { level: options.level }),
      ...(options.emitRoots === undefined ? {} : { emitRoots: options.emitRoots }),
      locate: (resource, pointer) => {
        const name = input.plan?.modelNames[resource];
        return name === undefined ? options.locate?.(resource, pointer) : locateModel(name);
      },
      ...(options.specifiers === undefined ? {} : { specifiers: options.specifiers }),
    },
  );
  const banner = `/* Generated by ${options.owner}. Do not edit. */\n`;
  const withBanner = (source: string): string => (source === '' ? '' : `${banner}${source}`);
  return {
    shared: withBanner(shared),
    chunks: new Map([...chunks].map(([name, source]) => [name, withBanner(source)] as const)),
    rootChunks,
    exports,
    fastExports,
    passExports,
    diagnostics,
  };
}

export interface GraphValidatorsInput {
  readonly graphs: readonly SchemaGraph[];
  readonly defaultValidation: GolemProfile['validation'];
  readonly additionalSchemas?: Readonly<Record<string, JsonSchema>>;
  readonly operations?: SdkValidatorsInput['operations'];
}

/** The own root ids (`codecId`, `#wire`, `#model-only`, `#wire-only`) compiled from `graphs`. */
export function compiledGraphRootIds(
  graphs: readonly SchemaGraph[],
  defaultValidation: GolemProfile['validation'],
): ReadonlySet<string> {
  const compiled = compiledGraphCodecIds(graphs, defaultValidation);
  const ownSchemas = new Set<string>();
  for (const graph of graphs) {
    for (const node of graph.nodes.values()) {
      if (node.kind === 'reference' || !compiled.has(node.codecId)) continue;
      ownSchemas.add(node.codecId);
      if (!node.sameSchema) ownSchemas.add(`${node.codecId}#wire`);
      if (node.modelOnlyJsonSchema !== undefined) ownSchemas.add(`${node.codecId}#model-only`);
      if (node.wireOnlyJsonSchema !== undefined) ownSchemas.add(`${node.codecId}#wire-only`);
    }
  }
  return ownSchemas;
}

/**
 * Compile `SchemaGraph` models directly to validators without going through `buildCodecValidationPlan`,
 * while still supporting `additionalSchemas` (e.g. tag schemas) and OpenAPI SDK `operations`.
 */
export function compileGraphValidators(
  input: GraphValidatorsInput,
  options: PlanValidatorsOptions,
): PlanValidators {
  const compiled = compiledGraphCodecIds(input.graphs, input.defaultValidation);
  const ownSchemas = new Set<string>();
  const modelNames: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const graph of input.graphs) {
    for (const node of graph.nodes.values()) {
      if (node.kind === 'reference' || !compiled.has(node.codecId)) continue;
      const own = (id: string): void => {
        ownSchemas.add(id);
        modelNames[id] = node.name;
      };
      own(node.codecId);
      if (!node.sameSchema) own(`${node.codecId}#wire`);
      if (node.modelOnlyJsonSchema !== undefined) own(`${node.codecId}#model-only`);
      if (node.wireOnlyJsonSchema !== undefined) own(`${node.codecId}#wire-only`);
    }
  }
  const extraRoots = new Map<string, unknown>();
  for (const [id, schema] of Object.entries(input.additionalSchemas ?? {}).sort(([left], [right]) => compareText(left, right))) {
    extraRoots.set(id, withoutOwnId(lowerDiscriminatorMappings(schema), id));
  }
  const loweredSchemas = new Map<unknown, unknown>();
  const lowerOnce = (schema: unknown): unknown => {
    if (!loweredSchemas.has(schema)) loweredSchemas.set(schema, lowerDiscriminatorMappings(schema));
    return loweredSchemas.get(schema);
  };
  const extraResources = new Map<string, unknown>();
  for (const operation of input.operations ?? []) {
    for (const [name, schema] of Object.entries(operation.roots)) {
      const root = lowerOnce(schema);
      if (ownSchemas.has(name) || extraRoots.has(name)) {
        throw new Error(`Cannot compile the SDK validators: the operation root ${JSON.stringify(name)} has the name of another root.`);
      }
      extraRoots.set(name, root);
    }
    for (const [name, schema] of Object.entries(operation.resources)) {
      const resource = lowerOnce(schema);
      if (extraResources.has(name) && !sameSchema(extraResources.get(name), resource)) {
        throw new Error(`Cannot compile the SDK validators: two operations give the resource ${JSON.stringify(name)} different schemas.`);
      }
      extraResources.set(name, resource);
    }
  }
  for (const name of extraResources.keys()) {
    if (ownSchemas.has(name) || extraRoots.has(name)) {
      throw new Error(`Cannot compile the SDK validators: the resource ${JSON.stringify(name)} has the name of a root.`);
    }
  }
  const locateModel = options.locateModel ?? ((name: string): SchemaPlace => ({ where: `model ${name}` }));
  const { source, exports, fastExports, passExports, diagnostics, ir } = compileDescriptors(
    {
      graphs: input.graphs,
      defaultValidation: input.defaultValidation,
      ...(extraRoots.size === 0 ? {} : { extraRoots }),
      ...(extraResources.size === 0 ? {} : { extraResources }),
      ...(options.validations === undefined ? {} : { validations: options.validations }),
    },
    {
      unknownFormats: options.unknownFormats,
      documentName: options.documentName,
      language: 'ts',
      fastPath: ownSchemas,
      ...(options.level === undefined ? {} : { level: options.level }),
      ...(options.emitRoots === undefined ? {} : { emitRoots: options.emitRoots }),
      locate: (resource, pointer) => {
        const name = modelNames[resource];
        return name === undefined ? options.locate?.(resource, pointer) : locateModel(name);
      },
      ...(options.specifiers === undefined ? {} : { specifiers: options.specifiers }),
      ...(options.modelOwners === undefined ? {} : { modelOwners: options.modelOwners }),
    },
  );
  const banner = `/* Generated by ${options.owner}. Do not edit. */\n`;
  return {
    source: source === '' ? '' : `${banner}${source}`,
    exports,
    fastExports,
    passExports,
    diagnostics,
    ...(ir === undefined ? {} : { ir }),
  };
}
