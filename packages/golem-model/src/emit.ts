import { deduplicateProjections, isGeneratedBrandKey, isGolemTagKey, linkedClassNames, modelClassRegistrationKey, type ProgramModelClassCount } from '@exprtlabs/golem/internal/type-analysis';
import { DEFAULT_MODEL_SUFFIXES } from './plan.js';
import * as ts from '@exprtlabs/golem/internal/ts';
import { PACKAGE_VERSION } from './package-info.js';
import {
  emitModelFromJSON,
  blockComment,
  isCode,
  packageKeysOf,
  runtimeLinesOf,
  MODEL_IMPORT_ORDER,
  wrapRootConversion,
  type Piece,
  code,
  emitCodecRuntimeCode,
  fileImports,
  helper,
  helperName,
  bindInput,
  identifier,
  inputOf,
  inputSlot,
  MODULE_CONSTANT_HELPERS,
  placeHelpers,
  ImportSource,
  join,
  literal,
  localCode,
  propertyKey,
  rt,
  rtType,
  sameCode,
  render,
  fromWireFunctionName,
  stringifyFunctionName,
  toWireFunctionName,
  type Code,
  type CodecRuntimeOptions,
  type Helper,
  type ImportOptions,
  type JsonValue,
  type SiblingWireWrite,
  emitModelFromInit,
  stripPlanName,
  wireStringifyExportName,
  writesWireStringify,
  descriptorNeedsConversion,
  serdeFunctions,
  extraKeyValues,
  wireDiffers,
  type FromJsonModelResolver,
  type ModelConversionDescriptor,
  type NestedImportedSerde,
  type SerdeResolver,
  presentKeysCode,
  wireCheckedDeserializer,
} from '@exprtlabs/golem/internal/emitter';
import { anonymousShapeKeys, childDescriptors, createSchemaGraph, codecPublicId, internDescriptors, mapNamedTypes, nodeHoldsSequence, patternSchemas, type SchemaGraph, type SchemaNode } from '@exprtlabs/golem/internal/schema-graph';
import { compareText, type GolemProfile } from '@exprtlabs/golem/generator-api';
import { assertNever, canonicalPath, displayPath, RESERVED_MODEL_MEMBERS } from '@exprtlabs/golem/internal/generator-support';
import type { ManifestIndex } from '@exprtlabs/golem/internal/type-analysis';
import type { ModelBoundary, ModelSpecification } from '@exprtlabs/golem/internal/type-analysis';
import { descriptorBuilder, describeRootKind, nonObjectRootDiagnostic, propertyType } from '@exprtlabs/golem/internal/type-analysis';
import {
  canonicalFilename,
  commonDirectory,
  companionOfSpecification,
  portableRelativeFilename,
  projectFilesImportedBy,
  sourceImportPath,
} from '@exprtlabs/golem/internal/type-analysis';
import type {
  ModelConstraint,
  SerdeFunctions,
} from '@exprtlabs/golem/internal/type-analysis';
import {
  canonicalSchemaKey,
  canonicalConstraintKey,
  constraintSchemaValues,
  createExecutableValidationMemo,
  isBrandDescriptor,
  mapConstraintSchemaValues,
  projectPortableConstraints,
  serdeWireDescriptor,
  validationBindingId,
  type ImportedFunction,
  type StringGuardApplyOn,
  type ExecutableValidationMemo,
  schemaForDescriptor,
  validationTagSchemaDescriptor,
  VALIDATION_KEYWORD,
} from '@exprtlabs/golem/internal/schema';

function bindingImportPath(binding: { readonly module: string; readonly specifier?: string }, output: string): string {
  return binding.specifier ?? sourceImportPath(binding.module, output);
}

function isModelDescriptor(value: unknown): value is ModelConversionDescriptor {
  return typeof value === 'object'
    && value !== null
    && typeof Reflect.get(value, 'kind') === 'string';
}

function mapConstraint(
  constraint: ModelConstraint,
  validationEnabled: boolean,
  wire: boolean,
  retainPredicates: boolean,
  definitions: Readonly<Record<string, ModelConversionDescriptor>>,
): ModelConstraint {
  if (!validationEnabled) return constraint;
  return mapConstraintSchemaValues(constraint, (value) =>
    isModelDescriptor(value) ? projectDescriptor(value, validationEnabled, wire, retainPredicates, definitions) : value);
}

/**
 * What a walk reaches below a descriptor: `structure` is the items, variants and properties; `wire` adds the wire
 * descriptor of a serde; `all` adds the schemas of the constraints.
 */
type DescriptorReach = 'structure' | 'wire' | 'all';

interface DescriptorVisitor {
  /** Runs on a descriptor before the descriptors below it. */
  readonly enter?: (descriptor: ModelConversionDescriptor) => void;
  /** Runs on a descriptor after the descriptors below it. */
  readonly leave?: (descriptor: ModelConversionDescriptor) => void;
}

/** The one read-only walk over a descriptor tree: below each descriptor it reaches the wire descriptor, then the constraint schemas, then the structure. */
function walkDescriptor(descriptor: ModelConversionDescriptor, visitor: DescriptorVisitor, reach: DescriptorReach = 'all'): void {
  const walk = (child: ModelConversionDescriptor): void => walkDescriptor(child, visitor, reach);
  visitor.enter?.(descriptor);
  const wireDescriptor = serdeWireDescriptor(descriptor.serde);
  if (reach !== 'structure' && wireDescriptor) walk(wireDescriptor);
  if (reach === 'all') {
    for (const constraint of descriptor.constraints ?? []) constraintSchemaValues(constraint).filter(isModelDescriptor).forEach(walk);
  }
  childDescriptors(descriptor).forEach(walk);
  visitor.leave?.(descriptor);
}

/** A class that the validators import to test `instanceof`: its id is `classRef.id` of the descriptor, and `typeImport` says where it comes from. */
type ClassBinding = NonNullable<Extract<ModelConversionDescriptor, { readonly kind: 'class-value' }>['typeImport']>;

interface BindingRegistry {
  readonly validations: Map<string, ImportedFunction>;
  readonly serde: Map<string, SerdeFunctions>;
  readonly classes: Map<string, ClassBinding>;
}

/** An id names one function: a path from the project root, or a package import. A second binding with the id is the same function reached again, so the first stays. */
function registerValidation(bindings: Map<string, { readonly module: string; readonly specifier?: string; readonly exportName: string }>, binding: ImportedFunction): void {
  if (!bindings.has(binding.id)) bindings.set(binding.id, binding);
}

function registerSerde(bindings: Map<string, SerdeFunctions>, binding: SerdeFunctions): void {
  if (!bindings.has(binding.id)) bindings.set(binding.id, binding);
}

function visitDescriptor(
  descriptor: ModelConversionDescriptor,
  registry: BindingRegistry,
): void {
  walkDescriptor(descriptor, {
    enter: (item) => {
      // A validation named by its id alone has no function to import.
      for (const binding of item.validations ?? []) if (typeof binding !== 'string') registerValidation(registry.validations, binding);
      const serde = item.serde;
      if (serde) registerSerde(registry.serde, serdeFunctions(serde));
      if (item.kind === 'class-value' && item.classRef?.id !== undefined && item.typeImport !== undefined && !registry.classes.has(item.classRef.id)) {
        registry.classes.set(item.classRef.id, item.typeImport);
      }
    },
  });
}

/** A validation schema of a tag and its canonical key: schemas with one key share one compiled validator. */
export interface TagSchema {
  readonly key: string;
  readonly schema: Readonly<Record<string, unknown>>;
}

interface TagSchemaCompilation {
  readonly id: string;
  readonly schema: Readonly<Record<string, unknown>>;
}

/**
 * Give each distinct schema one id, in the order of its canonical key. Callback
 * identities and closed reference definitions are part of that key, so
 * equivalent schemas share a compiler while distinct executable or reference
 * semantics stay separate.
 */
export function deduplicateTagSchemas(
  schemas: readonly TagSchema[],
): readonly TagSchemaCompilation[] {
  const byKey = new Map<string, Readonly<Record<string, unknown>>>();
  for (const { key, schema } of schemas) if (!byKey.has(key)) byKey.set(key, schema);
  return [...byKey.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([, schema], index) => ({ id: `golem:model-tag:${index}`, schema }));
}

/**
 * What a tag schema serves. A `validating` schema names the validation functions of its tags, and the module that compiles it
 * imports them. A `diagnostics` schema holds the structural checks only, for a source whose models all stay off, which
 * imports no validation function: it is compiled to report an unknown format, never to validate.
 */
type TagSchemaUse = 'validating' | 'diagnostics';

/** The schemas of the tags in `descriptors`, for `use`. */
function tagSchemas(
  descriptors: readonly ModelConversionDescriptor[],
  use: TagSchemaUse,
  definitions: Readonly<Record<string, ModelConversionDescriptor>> = {},
  representation: 'model' | 'wire' = 'model',
): readonly TagSchema[] {
  const schemas = new Map<string, Readonly<Record<string, unknown>>>();
  const register = (schema: Readonly<Record<string, unknown>>): void => {
    const key = canonicalSchemaKey(schema);
    if (!schemas.has(key)) schemas.set(key, schema);
  };
  const schemaOptions = { definitions };
  const registerTags = (descriptor: ModelConversionDescriptor): void => {
    const constraints = [...(descriptor.constraints ?? [])].sort((left, right) =>
      compareText(canonicalConstraintKey(left), canonicalConstraintKey(right)));
    const validations = [...(descriptor.validations ?? [])].map(validationBindingId).sort();
    if (constraints.length > 0) {
      // Keep structural siblings in the same schema context as object and
      // array keywords. In particular, `additionalProperties` must see the
      // descriptor's declared properties, and contains bounds must remain
      // siblings of contains.
      const structural = schemaForDescriptor(
        validationTagSchemaDescriptor(descriptor, constraints, { definitions }),
        { ...schemaOptions, representation, executableBindings: use === 'validating' },
      );
      register(typeof structural === 'boolean' ? { allOf: [structural] } : structural);
    }
    if (use === 'validating' && validations.length > 0) register({ [VALIDATION_KEYWORD]: validations });
  };
  descriptors.forEach((descriptor) => walkDescriptor(descriptor, { enter: registerTags }, 'structure'));
  return [...schemas.entries()].map(([key, schema]) => ({ key, schema }));
}

/**
 * TypeScript brands are commonly expressed as an intersection such as `string & { readonly __wireCode?: never }`. The
 * brand carries no wire data and must not turn a scalar JSON value into an impossible allOf of a scalar and an object.
 * The scalar of such an intersection; a genuine object intersection has none.
 */
function brandedScalar(descriptor: ModelConversionDescriptor): ModelConversionDescriptor | undefined {
  if (descriptor.kind !== 'intersection') return undefined;
  const scalar = descriptor.variants.find((item) =>
    item.kind === 'string' || item.kind === 'number' || item.kind === 'boolean' || item.kind === 'null',
  );
  return scalar && descriptor.variants.every((item) => item === scalar || isBrandDescriptor(item)) ? scalar : undefined;
}

function projectDescriptor(
  descriptor: ModelConversionDescriptor,
  validationEnabled: boolean,
  wire: boolean,
  retainPredicates = !wire,
  definitions: Readonly<Record<string, ModelConversionDescriptor>> = {},
): ModelConversionDescriptor {
  const constraints = wire && !retainPredicates
    ? projectPortableConstraints(descriptor.constraints ?? [], { definitions, executableMemo: executableMemos.get(definitions) }, descriptor)
    : descriptor.constraints ?? [];
  if (wire && descriptor.serde) {
    const wireDescriptor = serdeWireDescriptor(descriptor.serde);
    return wireDescriptor
      ? projectDescriptor(wireDescriptor, validationEnabled, true, true, definitions)
      : { kind: 'unknown' };
  }
  const project = (item: ModelConversionDescriptor): ModelConversionDescriptor =>
    projectDescriptor(item, validationEnabled, wire, retainPredicates, definitions);
  const scalar = wire ? brandedScalar(descriptor) : undefined;
  let projected: ModelConversionDescriptor;
  if (scalar) projected = project(scalar);
  else switch (descriptor.kind) {
    case 'array': projected = {
      kind: 'array',
      ...(descriptor.isReadonly ? { isReadonly: true as const } : {}),
      item: project(descriptor.item),
    }; break;
    case 'tuple':
      projected = {
        kind: 'tuple',
        ...(descriptor.isReadonly ? { isReadonly: true as const } : {}),
        items: descriptor.items.map(project),
        ...(descriptor.optionalFrom === undefined ? {} : { optionalFrom: descriptor.optionalFrom }),
        ...(descriptor.rest ? {
          rest: { index: descriptor.rest.index, item: project(descriptor.rest.item) },
        } : {}),
      };
      break;
    case 'union': projected = {
      kind: 'union',
      variants: descriptor.variants.map(project),
      // Variants map one to one, so the tag table keeps its indexes.
      ...(descriptor.discriminator ? { discriminator: descriptor.discriminator } : {}),
    }; break;
    case 'intersection': projected = { kind: 'intersection', variants: descriptor.variants.map(project) }; break;
    case 'object':
      projected = {
        kind: 'object',
        ...(descriptor.projection ? { projection: true as const } : {}),
        ...(descriptor.readonlyProperties ? { readonlyProperties: descriptor.readonlyProperties } : {}),
        properties: Object.fromEntries(Object.entries(descriptor.properties).map(([name, item]) => [name, project(item)])),
        required: descriptor.required,
        additionalProperties: typeof descriptor.additionalProperties === 'object'
          ? project(descriptor.additionalProperties)
          : descriptor.additionalProperties,
        ...(descriptor.additionalPropertiesDeclared ? { additionalPropertiesDeclared: true as const } : {}),
      };
      break;
    // `typeImport` is an absolute path used only while emitting imports; generated data keeps the name and the class reference.
    case 'class-value': projected = { kind: 'class-value', typeName: descriptor.typeName, ...(descriptor.classRef ? { classRef: descriptor.classRef } : {}) }; break;
    case 'any': case 'unknown': case 'never': case 'string': case 'number': case 'boolean': case 'bigint': case 'null': case 'undefined':
      projected = { kind: descriptor.kind };
      break;
    case 'literal': projected = { kind: 'literal', value: descriptor.value }; break;
    case 'reference':
      projected = { kind: 'reference', name: descriptor.name, ...(descriptor.projection ? { projection: true as const } : {}), ...(descriptor.construct ? { construct: true as const } : {}) };
      break;
    case 'generated-model': projected = { kind: 'generated-model', id: descriptor.id }; break;
    default: return assertNever(descriptor);
  }
  const normalizedConstraints = validationEnabled
    ? constraints.map(constraint => mapConstraint(constraint, validationEnabled, wire, retainPredicates, definitions))
      .sort((left, right) => compareText(JSON.stringify(left), JSON.stringify(right)))
    : [];
  const normalizedValidations = [...(descriptor.validations ?? [])].map(validationBindingId).sort();
  const metadata = !validationEnabled
    ? {}
    : {
      ...(descriptor.validations?.length && retainPredicates
        ? { validations: normalizedValidations }
        : {}),
      ...(normalizedConstraints.length ? { constraints: normalizedConstraints } : {}),
    };
  return { ...projected, ...metadata };
}

/** Identifies an imported class across descriptors: its module (or package specifier) and export name. */
function classImportKey(typeImport: { readonly exportName: string; readonly module: string; readonly specifier?: string }): string {
  return `${typeImport.specifier ?? typeImport.module}\0${typeImport.exportName}`;
}

/** The names a type text takes from other modules, as parts: the file imports the ones its types use. */
interface TypeNames {
  /** The local name of a class a TSerde field names, by `classImportKey`. */
  readonly classValue: (key: string) => Code | undefined;
  /** `<name><suffix>` of a model: imported from the file that holds the model, or this file's own. */
  readonly modelType: (name: string, suffix: 'JSON' | 'Init' | 'Fields') => Code;
  /** `<codec id><suffix>`: the local type of an SDK node that a descriptor names by its codec id. */
  readonly sdkNodeType: (codecId: string, suffix: 'JSON' | 'Init' | 'Fields') => Code;
}

function descriptorType(
  descriptor: ModelConversionDescriptor,
  mode: 'model' | 'wire' | 'init',
  names: TypeNames,
): Code {
  if (mode === 'wire' && descriptor.serde) {
    const wireDescriptor = serdeWireDescriptor(descriptor.serde);
    return wireDescriptor ? descriptorType(wireDescriptor, 'wire', names) : code`unknown`;
  }
  switch (descriptor.kind) {
    case 'any': return code`any`;
    case 'unknown': return code`unknown`;
    case 'never': return code`never`;
    case 'string': return code`string`;
    case 'number': return code`number`;
    case 'boolean': return code`boolean`;
    case 'bigint': return code`bigint`;
    case 'null': return code`null`;
    case 'undefined': return code`undefined`;
    case 'class-value': {
      // A class value has no wire type of its own: only its TSerde codec converts it.
      if (mode === 'wire') return code`unknown`;
      // `Temporal.Instant` imported from a module is `<alias>.Instant`: the import brings in the outermost name.
      const alias = descriptor.typeImport && names.classValue(classImportKey(descriptor.typeImport));
      const path = descriptor.typeName.split('.');
      return join(alias ? [alias, ...path.slice(1).map(identifier)] : path.map(identifier), code`.`);
    }
    case 'literal': return literal(descriptor.value as JsonValue);
    case 'reference':
      return names.modelType(descriptor.name, mode === 'wire' ? 'JSON' : mode === 'init' ? 'Init' : 'Fields');
    case 'generated-model': return names.sdkNodeType(descriptor.id, mode === 'wire' ? 'JSON' : mode === 'init' ? 'Init' : 'Fields');
    case 'array': return code`${descriptor.isReadonly ? code`ReadonlyArray` : code`Array`}<${descriptorType(descriptor.item, mode, names)}>`;
    case 'tuple': {
      const items = descriptor.items.map((item, index) => {
        const type = descriptorType(item, mode, names);
        return descriptor.optionalFrom !== undefined && index >= descriptor.optionalFrom ? code`(${type})?` : type;
      });
      const readonlyTuple = descriptor.isReadonly ? code`readonly ` : code``;
      if (!descriptor.rest) return code`${readonlyTuple}[${join(items, code`, `)}]`;
      const restType = descriptorType(descriptor.rest.item, mode, names);
      return code`${readonlyTuple}[${join([...items.slice(0, descriptor.rest.index), code`...Array<${restType}>`, ...items.slice(descriptor.rest.index)], code`, `)}]`;
    }
    case 'union': return descriptor.variants.length > 0 ? join(descriptor.variants.map((item) => descriptorType(item, mode, names)), code` | `) : code`never`;
    case 'intersection': return descriptor.variants.length > 0 ? join(descriptor.variants.map((item) => descriptorType(item, mode, names)), code` & `) : code`unknown`;
    case 'object': {
      const properties = Object.entries(descriptor.properties).map(([name, item]) => {
        const optional = descriptor.required.includes(name) ? code`` : code`?`;
        const readonlyProperty = descriptor.readonlyProperties?.includes(name) ? code`readonly ` : code``;
        return code`${readonlyProperty}${propertyKey(name)}${optional}: ${descriptorType(item, mode, names)}`;
      });
      // The values of an additionalProperties tag have no index signature: the authored type has none.
      if (typeof descriptor.additionalProperties === 'object' && !descriptor.additionalPropertiesDeclared) properties.push(code`[key: string]: ${descriptorType(descriptor.additionalProperties, mode, names)}`);
      return code`{ ${join(properties, code`; `)} }`;
    }
    default: return assertNever(descriptor);
  }
}

function fieldDescriptors(
  checker: ts.TypeChecker,
  specification: ModelSpecification,
  describe: (type: ts.Type, context: ModelSpecification, seen?: ReadonlySet<ts.Type>, node?: ts.TypeNode) => ModelConversionDescriptor,
  fields: readonly ts.Symbol[],
): Map<string, ModelConversionDescriptor> {
  return new Map(
    fields.map((field) => [
      field.getName(),
      describe(
        propertyType(checker, field, specification.declaration),
        specification,
        undefined,
        (() => {
          const declaration = field.valueDeclaration ?? field.declarations?.[0];
          return declaration && (ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration))
            ? declaration.type
            : undefined;
        })(),
      ),
    ]),
  );
}

function descriptorReferences(
  descriptor: ModelConversionDescriptor,
  found = new Set<string>(),
  /** Collect only the references that name a class the app wrote (a field typed `Customer`, not `TCustomer`). */
  throughClass = false,
): Set<string> {
  walkDescriptor(descriptor, {
    leave: (item) => { if (item.kind === 'reference' && (!throughClass || item.construct)) found.add(item.name); },
  });
  return found;
}

function collectReferences(
  descriptor: ModelConversionDescriptor,
  owner: ModelSpecification,
  byName: ReadonlyMap<string, readonly ModelSpecification[]>,
  emitted: ReadonlySet<ModelSpecification>,
  pending: ModelSpecification[],
): void {
  walkDescriptor(descriptor, {
    leave: (item) => {
      if (item.kind !== 'reference') return;
      const candidates = byName.get(item.name) ?? [];
      const sameSource = candidates.filter((candidate) =>
        canonicalFilename(candidate.sourceFile.fileName) === canonicalFilename(owner.sourceFile.fileName),
      );
      const referenced = sameSource.length === 1
        ? sameSource[0]
        : candidates.length === 1
          ? candidates[0]
          : undefined;
      if (candidates.length > 1 && sameSource.length !== 1) {
        throw new Error(
          `Ambiguous generated type reference "${item.name}" in ${displayPath(owner.sourceFile.fileName)}.`,
        );
      }
      if (referenced && !emitted.has(referenced)) pending.push(referenced);
    },
  });
}

export interface SourceModelGraph {
  readonly source: string;
  readonly output: string;
  readonly identityRoot: string;
  readonly definitions: Readonly<Record<string, ModelConversionDescriptor>>;
  readonly registry: BindingRegistry;
  readonly schemas: readonly TagSchema[];
  /** Every model this companion names: its own, inlined ones, and sibling models. */
  readonly emitted: readonly ModelSpecification[];
  /**
   * Models another source of the same job declares. Their companion
   * emits their code; this companion references them by codec id.
   */
  readonly siblings: readonly ModelSpecification[];
  /** The job's descriptor builder, which describes the fields of a model that is an SDK model's fields. */
  readonly describe: ReturnType<typeof descriptorBuilder>;
}

/** A job's executable-validation memo, keyed by the lookup objects its walks receive. */
const executableMemos = new WeakMap<object, ExecutableValidationMemo>();

/** One job's type analysis: every model is described once, shared by all companions. */
interface JobAnalysis {
  readonly checker: ts.TypeChecker;
  readonly describe: ReturnType<typeof descriptorBuilder>;
  readonly described: Map<ModelSpecification, ModelConversionDescriptor>;
  /** Canonical filenames of the job's model sources. */
  readonly sources: ReadonlySet<string>;
  readonly executableMemo: ExecutableValidationMemo;
  /** The files each file imports or re-exports, by canonical filename; filled as the import graphs are read. */
  readonly directImports: Map<string, readonly string[]>;
  /** The job's model-file suffixes: a model file of a shared package is read through an import. */
  readonly suffixes: readonly string[];
  /** The parsed file of a canonical filename, when the program holds it. */
  readonly sourceFileOf: (filename: string) => ts.SourceFile | undefined;
  /**
   * Descriptors of every job model and projection by name, for schema
   * lookups that follow a sibling model's own references. Built once every
   * model is described; names declared twice are left out.
   */
  lookup?: Readonly<Record<string, ModelConversionDescriptor>>;
}

/** The conversion descriptor of a model's fields type, described once per job. */
function describeRoot(job: JobAnalysis, specification: ModelSpecification): ModelConversionDescriptor {
  let descriptor = job.described.get(specification);
  if (!descriptor) {
    descriptor = job.describe(specification.fieldsType, specification, undefined, specification.fieldsNode);
    job.described.set(specification, descriptor);
  }
  return descriptor;
}

/**
 * A model emits the fields of an object. A root that a TSerde converts as a whole, or any other root
 * that is no object, has no fields to emit: it stops with RUNM1052 once its other uses have been described.
 */
function assertRootHasFields(specification: ModelSpecification, definition: ModelConversionDescriptor): void {
  const found = 'serde' in definition ? 'a type that a TSerde converts as a whole'
    : definition.kind === 'object' ? undefined
      : describeRootKind(definition.kind);
  if (found) throw nonObjectRootDiagnostic(specification.sourceFile, specification.declaration, specification.emitClass ? 'IModel' : 'IObject', found);
}

/** Describe every model of the job once and index the results for lookups. */
export function describeJob(job: JobAnalysis, specifications: readonly ModelSpecification[]): void {
  const byName = new Map<string, ModelConversionDescriptor | null>();
  for (const specification of specifications) {
    if (!job.sources.has(canonicalFilename(specification.sourceFile.fileName))) continue;
    const descriptor = describeRoot(job, specification);
    byName.set(specification.name, byName.has(specification.name) ? null : descriptor);
  }
  const lookup: Record<string, ModelConversionDescriptor> = Object.create(null);
  for (const [name, descriptor] of job.describe.projections) lookup[name] = descriptor;
  for (const [name, descriptor] of byName) if (descriptor) lookup[name] = descriptor;
  job.lookup = lookup;
}

export function createJobAnalysis(
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
  manifestIndex: ManifestIndex,
  profile: GolemProfile,
  sources: readonly string[],
  isDefaultLibraryFile: (file: ts.SourceFile) => boolean,
  programFiles: () => readonly ts.SourceFile[],
  identityRoot?: string,
  sourceFileOf?: (filename: string) => ts.SourceFile | undefined,
  boundary?: ModelBoundary,
): JobAnalysis {
  const stableIdentityRoot = canonicalFilename(identityRoot ?? commonDirectory(
    specifications.map((specification) => specification.sourceFile.fileName),
  ));
  const modelSources = new Set(sources.map(canonicalFilename));
  return {
    checker,
    describe: descriptorBuilder(checker, specifications, manifestIndex, {
      validationLevel: profile.validation,
      allowAny: profile.allowAny ?? false,
      identityRoot: stableIdentityRoot,
      allowUnresolved: true,
      nameFor: undefined,
      modelSources,
      boundary,
      typeErrorAt: undefined,
      isDefaultLibraryFile,
      programFiles,
    }),
    described: new Map(),
    sources: modelSources,
    executableMemo: createExecutableValidationMemo(),
    directImports: new Map(),
    suffixes: boundary?.suffixes ?? DEFAULT_MODEL_SUFFIXES,
    sourceFileOf: sourceFileOf ?? ((filename) => specifications
      .find((specification) => canonicalFilename(specification.sourceFile.fileName) === filename)?.sourceFile),
  };
}

/** The project files a file imports or re-exports. A package, a declaration file and a file the program lacks are left out. */
function directImports(job: JobAnalysis, file: ts.SourceFile): readonly string[] {
  const key = canonicalFilename(file.fileName);
  const known = job.directImports.get(key);
  if (known) return known;
  const imports = projectFilesImportedBy(file, job.checker, job.suffixes);
  job.directImports.set(key, imports);
  return imports;
}

/** Every project file `file` reaches through imports and re-exports, whatever the depth. */
function importedFiles(job: JobAnalysis, file: ts.SourceFile): ReadonlySet<string> {
  const reached = new Set<string>();
  const pending = [file];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const imported of directImports(job, next)) {
      if (reached.has(imported)) continue;
      reached.add(imported);
      const parsed = job.sourceFileOf(imported);
      if (parsed) pending.push(parsed);
    }
  }
  return reached;
}

/** Build one source graph without emitting application or generated code. */
export function analyzeSourceGraph(
  source: string,
  output: string,
  specifications: readonly ModelSpecification[],
  profile: GolemProfile,
  identityRoot: string | undefined,
  job: JobAnalysis,
): SourceModelGraph | undefined {
  const stableIdentityRoot = canonicalFilename(identityRoot ?? commonDirectory(
    specifications.map((specification) => specification.sourceFile.fileName),
  ));
  const { describe } = job;
  const canonicalSource = canonicalFilename(source);
  const local = specifications.filter((item) => canonicalFilename(item.sourceFile.fileName) === canonicalSource);
  if (local.length === 0) return undefined;
  // A model of another file this source imports is emitted by that file's companion. The import graph is the source's
  // own, so the companion is the same in every app that generates it.
  const imported = importedFiles(job, local[0].sourceFile);
  // A field typed with an app class reaches its model through the class's generated base, and that class file need not import the model file.
  const classModels = new Set<string>();
  const isSibling = (specification: ModelSpecification): boolean => {
    const owner = canonicalFilename(specification.sourceFile.fileName);
    return owner !== canonicalSource && (imported.has(owner) || classModels.has(specification.name));
  };
  const byName = new Map<string, ModelSpecification[]>();
  for (const specification of specifications) {
    const candidates = byName.get(specification.name) ?? [];
    candidates.push(specification);
    byName.set(specification.name, candidates);
  }
  let definitions: Record<string, ModelConversionDescriptor> = {};
  const emitted = new Set<ModelSpecification>();
  const siblings = new Set<ModelSpecification>();
  const projections = new Map<string, ModelConversionDescriptor>();
  const pending = [...local];
  const collectProjections = (descriptor: ModelConversionDescriptor, owner: ModelSpecification): void => {
    for (const name of descriptorReferences(descriptor)) {
      const projection = describe.projections.get(name);
      if (!projection || projections.has(name)) continue;
      projections.set(name, projection);
      // A projection can reach a class (`Pick<TOrder, 'customer'>`), so its models count as siblings before they are asked for.
      descriptorReferences(projection, classModels, true);
      collectReferences(projection, owner, byName, emitted, pending);
      collectProjections(projection, owner);
    }
  };
  while (pending.length > 0) {
    const specification = pending.shift();
    if (!specification || emitted.has(specification)) continue;
    const duplicate = [...emitted].find((item) => item.name === specification.name);
    if (duplicate) throw new Error(`Generated model symbol collision for "${specification.name}" in ${displayPath(source)}.`);
    const descriptor = describeRoot(job, specification);
    definitions[specification.name] = descriptor;
    emitted.add(specification);
    if (isSibling(specification)) {
      // Its companion owns its conversion code and nested models.
      siblings.add(specification);
      continue;
    }
    descriptorReferences(descriptor, classModels, true);
    collectReferences(descriptor, specification, byName, emitted, pending);
    collectProjections(descriptor, specification);
  }
  for (const [name, projection] of projections) definitions[name] = projection;
  definitions = deduplicateProjections(definitions, new Set(projections.keys()));
  const owned = Object.fromEntries(Object.entries(definitions).filter(([name]) =>
    ![...siblings].some((sibling) => sibling.name === name)));
  const registry: BindingRegistry = { validations: new Map(), serde: new Map(), classes: new Map() };
  Object.values(owned).forEach((descriptor) => visitDescriptor(descriptor, registry));
  const ownedSpecifications = [...emitted].filter((specification) => !siblings.has(specification));
  // A model never validates above its project, so a project that does not validate has no model that does.
  const anyDeclValidation = profile.validation !== false && ownedSpecifications.some((specification) => specification.validation !== false);
  if (!anyDeclValidation) { registry.validations.clear(); registry.classes.clear(); }
  // Sibling models keep their own references; lookups fall back to the job's descriptors.
  const lookup: Record<string, ModelConversionDescriptor> = Object.assign(
    Object.create(job.lookup ?? null),
    definitions,
  );
  executableMemos.set(lookup, job.executableMemo);
  const wireDefinitions = Object.fromEntries(
    Object.entries(definitions).map(([name, descriptor]) => [name, projectDescriptor(descriptor, profile.validation !== false, true, false, lookup)]),
  );
  const wireLookup: Record<string, ModelConversionDescriptor> = Object.assign(
    Object.create(job.lookup ?? null),
    wireDefinitions,
  );
  executableMemos.set(wireLookup, job.executableMemo);
  // A source whose models are all off imports no validation function (`validatorImports`), so its schemas name none.
  const tagUse: TagSchemaUse = anyDeclValidation ? 'validating' : 'diagnostics';
  const schemas = [
    ...tagSchemas(Object.values(owned), tagUse, lookup, 'model'),
    ...tagSchemas(Object.keys(owned).map((name) => wireDefinitions[name]), tagUse, wireLookup, 'wire'),
  ];
  return {
    source,
    output,
    identityRoot: stableIdentityRoot,
    definitions,
    registry,
    schemas,
    emitted: [...emitted],
    siblings: [...siblings],
    describe,
  };
}

interface SourceSchemaGraphOptions {
  /** Job-fixed codec ids by model name, for this source's models and its siblings. */
  readonly codecIds?: ReadonlyMap<string, string>;
  /** Job-fixed codec ids of models that share a short name, for the models this source defines. */
  readonly fixedIds?: ReadonlyMap<string, string>;
  /** Models emitted by another companion of the job. */
  readonly siblings?: readonly ModelSpecification[];
  /** What a model that sets no `validation` does: the validation of the app's profile. */
  readonly defaultValidation?: GolemProfile['validation'];
  /** Codec ids and aliases of models emitted elsewhere that publish residual schemas. */
  readonly externalResidualIds?: { readonly modelOnly: ReadonlySet<string>; readonly wireOnly: ReadonlySet<string> };
  /** Codec ids and aliases of models emitted elsewhere that publish a `#wire` schema. */
  readonly externalWireIds?: ReadonlySet<string>;
  /** The unnamed object types a validating model of another source of the job holds; see `validatedShapeKeys`. */
  readonly validatedShapes?: ReadonlySet<string>;
  /** Project-level string guard binding id injected on authored string fields. */
  readonly stringGuardId?: string;
  /** Planes where the project-level string guard runs. */
  readonly stringGuardApplyOn?: StringGuardApplyOn;
}

interface SourceEntry {
  readonly name: string;
  readonly descriptor: ModelConversionDescriptor;
  readonly emitClass: boolean;
  readonly validation?: GolemProfile['validation'];
}

/** The models of a source to intern, each with its validation level. */
function sourceEntries(
  definitions: Readonly<Record<string, ModelConversionDescriptor>>,
  emitted: readonly ModelSpecification[],
  options: SourceSchemaGraphOptions,
): SourceEntry[] {
  const siblings = new Set(options.siblings ?? []);
  const interned = new Set<string>();
  const entries: SourceEntry[] = [];
  for (const specification of emitted) {
    interned.add(specification.name);
    const descriptor = definitions[specification.name];
    if (!descriptor) continue;
    entries.push({
      name: specification.name,
      // A sibling is a codec reference: its schema and code come from its companion.
      descriptor: siblings.has(specification) ? { kind: 'reference', name: specification.name } : descriptor,
      emitClass: siblings.has(specification) ? false : specification.emitClass,
      // A model that sets `validation` keeps it (the project's level caps it); any other follows the profile of the app.
      ...(specification.validation ?? options.defaultValidation) === undefined ? {} : { validation: specification.validation ?? options.defaultValidation },
    });
  }
  for (const [name, descriptor] of Object.entries(definitions)) {
    if (interned.has(name)) continue;
    entries.push({ name, descriptor, emitClass: false, ...(options.defaultValidation === undefined ? {} : { validation: options.defaultValidation }) });
  }
  return entries;
}

/** The keys of the unnamed object types that a validating model of the source holds (see `SchemaGraphOptions.validatedShapes`). */
export function validatedShapeKeys(
  definitions: Readonly<Record<string, ModelConversionDescriptor>>,
  emitted: readonly ModelSpecification[],
  options: SourceSchemaGraphOptions = {},
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const entry of sourceEntries(definitions, emitted, options)) {
    if (entry.validation !== false) anonymousShapeKeys(entry.descriptor, keys);
  }
  return keys;
}

export function internSourceDefinitions(
  definitions: Readonly<Record<string, ModelConversionDescriptor>>,
  emitted: readonly ModelSpecification[],
  options: SourceSchemaGraphOptions = {},
): ReturnType<typeof createSchemaGraph> {
  const entries = sourceEntries(definitions, emitted, options);
  const validatedShapes = options.validatedShapes ?? validatedShapeKeys(definitions, emitted, options);
  const schemaGraph = createSchemaGraph({}, {
    ...(options.codecIds ? { codecIds: options.codecIds } : {}),
    ...(options.fixedIds ? { fixedIds: options.fixedIds } : {}),
    ...(options.externalResidualIds ? { externalResidualIds: options.externalResidualIds } : {}),
    ...(options.externalWireIds ? { externalWireIds: options.externalWireIds } : {}),
    ...(options.stringGuardId === undefined ? {} : { stringGuardId: options.stringGuardId }),
    ...(options.stringGuardApplyOn === undefined ? {} : { stringGuardApplyOn: options.stringGuardApplyOn }),
    validatedShapes,
  });
  internDescriptors(schemaGraph, entries);
  schemaGraph.seal();
  return schemaGraph;
}

/** One entry per model; the names of its linked classes are more exact names for the codec. */
export function codecEntriesForGraph(
  graph: SourceModelGraph,
  schemaGraph: SchemaGraph | undefined,
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
): ReadonlyArray<{
  readonly source: string;
  readonly name: string;
  readonly codecId: string;
  readonly classNames: readonly string[];
}> {
  const internedSchemaGraph = schemaGraph ?? internSourceDefinitions(graph.definitions, graph.emitted);
  return graph.emitted.map((specification) => {
    const descriptor = descriptorOf(graph.definitions, specification.name);
    const node = internedSchemaGraph.nodeFor(descriptor, specification.name, specification.emitClass);
    return {
      source: portableRelativeFilename(specification.sourceFile.fileName, graph.identityRoot),
      name: specification.name,
      classNames: linkedClassNames(checker, specification, specifications),
      codecId: node?.codecId ?? codecPublicId(specification.name, descriptor, undefined, { source: 'typescript', constructs: specification.emitClass }),
    };
  });
}

/**
 * The user validation functions and the classes a job's generated validators import, keyed by binding id or class id; import paths
 * are relative to `validatorsFile`.
 */
export function validatorImports(
  graphs: readonly SourceModelGraph[],
  profile: GolemProfile,
  validatorsFile: string,
  stringGuard?: ImportedFunction,
): ReadonlyMap<string, { readonly importPath: string; readonly exportName: string }> {
  const bindings = new Map<string, { readonly module: string; readonly specifier?: string; readonly exportName: string }>();
  const anyDeclValidation = profile.validation !== false
    && graphs.some((graph) => graph.emitted.some((specification) => specification.validation !== false));
  for (const graph of graphs) {
    if (profile.validation === false || !graph.emitted.some((specification) => specification.validation !== false)) continue;
    for (const binding of graph.registry.validations.values()) registerValidation(bindings, binding);
    for (const [id, binding] of graph.registry.classes) if (!bindings.has(id)) bindings.set(id, binding);
  }
  if (anyDeclValidation && stringGuard !== undefined) {
    registerValidation(bindings, stringGuard);
  }
  return new Map([...bindings]
    .sort(([left], [right]) => compareText(left, right))
    .map(([id, binding]) => [id, { importPath: bindingImportPath(binding, validatorsFile), exportName: binding.exportName }] as const));
}

/**
 * The node codecs of the golem-mode SDKs that a model file names by the SDK's codec id. Each SDK's codecs file is one import
 * source for the whole file.
 */
interface SdkNodeCodecs {
  readonly find: (codecId: string) => NestedImportedSerde | undefined;
  /** The strip plan of an SDK node, imported from the SDK's codecs file. */
  readonly stripPlan: (codecId: string) => Code | undefined;
  readonly sources: readonly ImportSource[];
  /**
   * The type of an SDK node in one form: the SDK's own type when the SDK exports one (its plain, converted form is the model and init
   * form, and the wire form when the node converts nothing), else a local alias, which the file writes (`typeAliases`).
   */
  readonly type: (codecId: string, suffix: 'JSON' | 'Init' | 'Fields') => Code;
  /** The type aliases of the SDK node forms that the types of the file named, with the forms they name in turn. */
  readonly typeAliases: (describe: (descriptor: ModelConversionDescriptor, mode: 'model' | 'wire' | 'init') => Code) => readonly Code[];
}

function sdkNodeCodecs(sdks: AppOutputs['sdkCodecs'], output: string, validation: GolemProfile['validation']): SdkNodeCodecs {
  // One source for each codecs file; the import statement holds only the names the file's code uses.
  const codecsSources = (sdks ?? []).map((sdk) => ({ sdk, source: new ImportSource(sourceImportPath(sdk.file, output)) }));
  // One type source for each module of the SDK that declares types, and the SDK's own type of each node by codec id (the first SDK that has one).
  const typeSources = new Map<string, ImportSource>();
  const ownTypes = new Map<string, { readonly source: ImportSource; readonly name: string }>();
  for (const { sdk } of codecsSources) {
    for (const [codecId, { file, name }] of sdk.types) {
      let source = typeSources.get(file);
      if (source === undefined) typeSources.set(file, source = new ImportSource(sourceImportPath(file, output), true));
      if (!ownTypes.has(codecId)) ownTypes.set(codecId, { source, name });
    }
  }
  // Each form asked for, by a key that tells two asks of one form alike, with its codec id and suffix.
  const asked = new Map<string, { readonly codecId: string; readonly suffix: Parameters<SdkNodeCodecs['type']>[1] }>();
  const written = new Set<string>();
  return {
    find(codecId) {
      for (const { sdk, source } of codecsSources) {
        const node = sdk.graph.nodeByCodecId(codecId);
        if (node === undefined) continue;
        return {
          stringify: source.name(stringifyFunctionName(node.id)),
          fromWire: source.name(fromWireFunctionName(node.id)),
          toWire: source.name(toWireFunctionName(node.id)),
          sequence: nodeHoldsSequence(node),
          // The codecs file of the SDK is written by this job, at this level, so it exports the wire stringify exactly when `writesWireStringify` says.
          wireStringify: writesWireStringify(node, validation) ? source.name(wireStringifyExportName(node.codecId)) : undefined,
        };
      }
      return undefined;
    },
    stripPlan(codecId) {
      for (const { sdk, source } of codecsSources) {
        if (sdk.graph.nodeByCodecId(codecId) !== undefined) return source.name(stripPlanName(codecId));
      }
      return undefined;
    },
    sources: [...codecsSources.map(({ source }) => source), ...typeSources.values()],
    type(codecId, suffix) {
      const own = ownTypes.get(codecId);
      if (own !== undefined && (suffix !== 'JSON' || !wireDiffers(sdkNodeOf(sdks, codecId).node))) return own.source.name(own.name, { alias: codecId });
      asked.set(`${codecId}${NODE_FORM}${suffix}`, { codecId, suffix });
      return identifier(`${codecId}${suffix}`);
    },
    typeAliases(describe) {
      const lines: Code[] = [];
      const modes = { Fields: 'model', JSON: 'wire', Init: 'init' } as const;
      // Writing the type of a form can ask for other forms: go on until every form asked for is written.
      const unwritten = (): [string, { readonly codecId: string; readonly suffix: keyof typeof modes }][] => [...asked].filter(([form]) => !written.has(form)).sort(([a], [b]) => compareText(a, b));
      for (let pending = unwritten(); pending.length > 0; pending = unwritten()) {
        for (const [form, { codecId, suffix }] of pending) {
          written.add(form);
          lines.push(code`type ${identifier(`${codecId}${suffix}`)} = ${describe(sdkNodeDescriptor(sdks, codecId), modes[suffix])};`);
        }
      }
      return lines.length === 0 ? lines : [...lines, BLANK];
    },
  };
}

/** Separates the codec id from the form in the name of a type form that the file asked for. */
const NODE_FORM = '\0';

/** The SDK graph that holds the node with codec id `codecId`, and the node. */
function sdkNodeOf(sdks: AppOutputs['sdkCodecs'], codecId: string): { readonly graph: SchemaGraph; readonly node: SchemaNode } {
  for (const sdk of sdks ?? []) {
    const node = sdk.graph.nodeByCodecId(codecId);
    if (node !== undefined) return { graph: sdk.graph, node };
  }
  throw new Error(`Internal error: no SDK node with the codec id "${codecId}" for the generated file.`);
}

/**
 * The descriptor of the SDK node with codec id `codecId`, with each schema it names written as a reference by codec id, so a type
 * of it names the aliases of the other SDK nodes and the type of a schema that reaches itself is finite.
 */
function sdkNodeDescriptor(sdks: AppOutputs['sdkCodecs'], codecId: string): ModelConversionDescriptor {
  const { graph, node } = sdkNodeOf(sdks, codecId);
  return mapNamedTypes(node.descriptor, (named) => {
    const target = graph.nodeFor(named);
    return { kind: 'generated-model', id: target?.codecId ?? (named.kind === 'reference' ? named.name : named.id) };
  });
}

/** What the app generated beside its model files, which a model file reads. */
interface AppOutputs {
  /**
   * The generated validators module, the name it exports each root under and the name of each root's fast check (see
   * `PlanValidators.exports` and `fastExports`); set when the app validates.
   */
  readonly validators?: { readonly module: string; readonly exports: ReadonlyMap<string, string>; readonly fastExports: ReadonlyMap<string, string>; readonly passExports: ReadonlyMap<string, { readonly structure: string; readonly predicates: string }> };
  /**
   * The codecs files of the golem-mode SDKs, each with its schema graph. A model that holds an SDK type which reaches itself
   * converts the inner occurrence with the node codec the file exports, under the SDK's codec id.
   */
  readonly sdkCodecs?: readonly {
    readonly file: string;
    readonly graph: SchemaGraph;
    /** The SDK's own type of each node it exports a type for, by codec id: the module that declares it and its export name. */
    readonly types: ReadonlyMap<string, { readonly file: string; readonly name: string }>;
  }[];
  /** Direct `extends model<T>()` class counts across the whole program, by specification. */
  readonly programModelClasses?: ReadonlyMap<ModelSpecification, ProgramModelClassCount>;
  /** Project root (tsconfig directory) used for portable relative file hashes in class registration keys. */
  readonly root?: string;
}

/** How this companion relates to the companions of the files its source imports. */
interface SiblingCodecOptions {
  /** Sibling codecs whose companion exports a wire stringify. */
  readonly siblingWire?: ReadonlyMap<string, SiblingWireWrite>;
  /** Whether each sibling codec's model is recursive, by codec id. */
  readonly siblingRecursion?: ReadonlyMap<string, boolean>;
  /**
   * Siblings whose sources import this one back. Their classes resolve by
   * codec id at decode time: importing the handwritten class would evaluate a
   * module whose base class is not initialized yet.
   */
  readonly cyclicSiblings?: ReadonlySet<string>;
}

/** Export name of an object-only model's conversion helper, keyed by codec id. */
function objectHelperExportName(kind: 'decode' | 'init', codecId: string): string {
  return `__golem${kind[0].toUpperCase()}${kind.slice(1)}_${codecId.replace(/[^A-Za-z0-9_$]/g, '_')}`;
}

/** Export name of a class model's registered base constructor, keyed by codec id. */
function modelBaseExportName(codecId: string): string {
  return `__golemBase_${codecId.replace(/[^A-Za-z0-9_$]/g, '_')}`;
}

/**
 * Everything the file takes from other modules, as parts: the code holds the part of each name it uses, and the import
 * statements hold exactly those names, in the order each source declares them.
 */
interface FileImports {
  /** `import "path"` of each sibling companion: it registers the codecs this file references by id when it loads. */
  readonly siblingCompanions: readonly Code[];
  /** One `import type` source for each class a TSerde field names. */
  readonly classSources: readonly ImportSource[];
  /** The other modules in statement order: sibling helpers and serde functions. */
  readonly sources: readonly ImportSource[];
  /** By `classImportKey`. */
  readonly classValues: ReadonlyMap<string, Code>;
  readonly siblingTypes: ReadonlyMap<string, Readonly<Record<'Fields' | 'JSON' | 'Init' | 'decode' | 'init', Code>>>;
  /** Registered base constructors of sibling class models, keyed by codec id. */
  readonly siblingBases: ReadonlyMap<string, Code>;
  /** The imported source functions of a serde pair, by binding id. */
  readonly serde: ReadonlyMap<string, { readonly serialize: Code; readonly deserialize: Code }>;
}

/**
 * Everything about one source that the sections of its model file read. `buildEmitContext` makes it once; no section
 * changes it, and each section returns its code.
 */
type CodecDataCallback = NonNullable<CodecRuntimeOptions['codecData']>;

interface EmitContext {
  readonly source: string;
  readonly output: string;
  readonly checker: ts.TypeChecker;
  readonly profile: GolemProfile;
  readonly siblingCodecs: SiblingCodecOptions;
  readonly appOutputs: AppOutputs;
  /** The data that extensions add to the codec of a node, by extension name (`CodecRuntimeOptions.codecData`). */
  readonly codecData?: CodecDataCallback;
  /** The Code of the enhancer that the extension on `model.validatorEnhancer` offers. */
  readonly validatorEnhancer?: Code;
  readonly sdkNodes: SdkNodeCodecs;
  readonly graph: SourceModelGraph;
  readonly schemaGraph: SchemaGraph;
  /** The models of this file. */
  readonly local: readonly ModelSpecification[];
  readonly localNames: ReadonlySet<string>;
  readonly fileLocalNames: ReadonlySet<string>;
  readonly classModelNames: ReadonlySet<string>;
  readonly objectOnlyNames: ReadonlySet<string>;
  /** Object-only models of another source, converted through their companion's exported helpers. */
  readonly siblingObjects: readonly ModelSpecification[];
  readonly siblingObjectNames: ReadonlySet<string>;
  readonly linkedByName: ReadonlyMap<string, ReturnType<typeof linkedClassNames>>;
  readonly projectionNames: ReadonlySet<string>;
  /** Projections that reach no serde value or model: they convert to themselves, so a use writes no call. */
  readonly identityProjections: ReadonlySet<string>;
  /** Object-only models that need no conversion (nor do any nested references): their `decode*`/`init*` pass `data` straight through. */
  readonly identityObjectOnly: ReadonlySet<string>;
  readonly imports: FileImports;
  readonly serdeBindings: readonly SerdeFunctions[];
  readonly serdeNames: ReadonlyMap<string, { readonly serialize: string; readonly deserialize: string }>;
}

/** The sibling codec node of the model a source writes as `name`: the exact name, since `A$` and `A_` share a short name. */
function siblingNodeOf(schemaGraph: SchemaGraph, name: string): SchemaNode | undefined {
  const node = schemaGraph.nodeFor({ kind: 'reference', name }, name);
  return node?.siblingCodec ? node : undefined;
}

/** The codec id of an object-only model of another source. */
function siblingObjectCodecId(schemaGraph: SchemaGraph, name: string): string {
  const node = siblingNodeOf(schemaGraph, name);
  if (!node) throw new Error(`Generated sibling codec is missing: ${name}`);
  return node.codecId;
}

function buildFileImports(
  output: string,
  graph: SourceModelGraph,
  schemaGraph: SchemaGraph,
  siblingObjects: readonly ModelSpecification[],
  serdeBindings: readonly SerdeFunctions[],
  serdeNames: ReadonlyMap<string, { readonly serialize: string; readonly deserialize: string }>,
  classEntries: readonly (readonly [string, { readonly importPath: string; readonly exportName: string }])[],
  classNames: ReadonlyMap<string, string>,
): FileImports {
  const classValues = new Map<string, Code>();
  const classSources = classEntries.map(([key, item]) => {
    const source = new ImportSource(item.importPath, true);
    classValues.set(key, source.name(item.exportName, { alias: classNames.get(key) }));
    return source;
  });
  const sources: ImportSource[] = [];
  const siblingTypes = new Map<string, Readonly<Record<'Fields' | 'JSON' | 'Init' | 'decode' | 'init', Code>>>();
  for (const item of siblingObjects) {
    const codecId = siblingObjectCodecId(schemaGraph, item.name);
    const source = new ImportSource(sourceImportPath(companionOfSpecification(item), output));
    siblingTypes.set(item.name, {
      Fields: source.name(`${item.name}Fields`, { typeOnly: true }),
      JSON: source.name(`${item.name}JSON`, { typeOnly: true }),
      Init: source.name(`${item.name}Init`, { typeOnly: true }),
      decode: source.name(objectHelperExportName('decode', codecId)),
      init: source.name(objectHelperExportName('init', codecId)),
    });
    sources.push(source);
  }
  const siblingBases = new Map<string, Code>();
  for (const item of graph.siblings) {
    if (!item.emitClass) continue;
    const node = siblingNodeOf(schemaGraph, item.name);
    if (!node) continue;
    const source = new ImportSource(sourceImportPath(companionOfSpecification(item), output));
    siblingBases.set(node.codecId, source.name(modelBaseExportName(node.codecId)));
    sources.push(source);
  }
  const serde = new Map<string, { readonly serialize: Code; readonly deserialize: Code }>();
  // The functions of one module are one import statement.
  const bindingSources = new Map<string, ImportSource>();
  const bindingSource = (binding: SerdeFunctions['serialize']): ImportSource => {
    const specifier = bindingImportPath(binding, output);
    let source = bindingSources.get(specifier);
    if (source === undefined) bindingSources.set(specifier, source = new ImportSource(specifier));
    return source;
  };
  for (const binding of serdeBindings) {
    const names = serdeNames.get(binding.id);
    if (!names) throw new Error(`Generated serde names are missing: ${binding.id}`);
    serde.set(binding.id, {
      serialize: bindingSource(binding.serialize).name(binding.serialize.exportName, { alias: `${names.serialize}Source` }),
      deserialize: bindingSource(binding.deserialize).name(binding.deserialize.exportName, { alias: `${names.deserialize}Source` }),
    });
  }
  sources.push(...bindingSources.values());
  return {
    // A sibling companion registers the codecs this module references by id.
    siblingCompanions: [...new Set(graph.siblings.map((item) => sourceImportPath(companionOfSpecification(item), output)))]
      .sort()
      .map((path) => code`import ${literal(path)};`),
    classSources,
    sources,
    classValues,
    siblingTypes,
    siblingBases,
    serde,
  };
}

function buildEmitContext(
  source: string,
  output: string,
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
  profile: GolemProfile,
  graph: SourceModelGraph,
  preparedSchemaGraph: SchemaGraph | undefined,
  siblingCodecs: SiblingCodecOptions,
  appOutputs: AppOutputs,
  codecData: CodecDataCallback | undefined,
  validatorEnhancer: Code | undefined,
): EmitContext {
  const { definitions, registry } = graph;
  const { cyclicSiblings } = siblingCodecs;
  const emitted = graph.emitted;
  const local = emitted.filter(item => canonicalFilename(item.sourceFile.fileName) === canonicalFilename(source));
  const localNames = new Set(emitted.map((specification) => specification.name));
  const fileLocalNames = new Set(local.map((specification) => specification.name));
  // A class-valued TSerde field names its class in the generated types. Each class is imported once under a
  // generated name, so two classes called `Money` from different modules do not collide.
  const classImports = new Map<string, { readonly importPath: string; readonly exportName: string }>();
  for (const descriptor of Object.values(definitions)) {
    walkDescriptor(descriptor, {
      enter: (item) => {
        if (item.kind === 'class-value' && item.typeImport) {
          const importPath = item.typeImport.specifier ?? sourceImportPath(item.typeImport.module, output);
          classImports.set(classImportKey(item.typeImport), { importPath, exportName: item.typeImport.exportName });
        }
      },
    }, 'wire');
  }
  const classEntries = [...classImports].sort(([, left], [, right]) => compareText(`${left.importPath}\0${left.exportName}`, `${right.importPath}\0${right.exportName}`));
  const classNames = new Map(classEntries.map(([key], index) => [key, `__golemClass${index}`] as const));
  // Object-only models of another source convert through their companion's exported helpers.
  const siblingObjects = graph.siblings.filter((specification) => !specification.emitClass);
  const siblingObjectNames = new Set(siblingObjects.map((specification) => specification.name));
  const objectOnlyNames = new Set(
    emitted
      .filter((specification) => !specification.emitClass && !siblingObjectNames.has(specification.name))
      .map((specification) => specification.name),
  );
  const linkedByName = new Map(
    emitted
      .filter((specification) => !cyclicSiblings?.has(specification.name))
      .map((specification) => [specification.name, linkedClassNames(checker, specification, specifications)] as const),
  );
  const schemaGraph = preparedSchemaGraph ?? internSourceDefinitions(definitions, emitted, { siblings: graph.siblings, defaultValidation: profile.validation });
  const classModelNames = new Set(emitted.filter((specification) => specification.emitClass).map((specification) => specification.name));
  const projectionNames = new Set([
    ...Object.keys(definitions).filter((name) => !localNames.has(name) && !classModelNames.has(name)),
    ...objectOnlyNames,
  ]);
  const identityProjections = new Set([...projectionNames].filter((name) => {
    const body = objectOnlyNames.has(name) ? undefined : definitions[name];
    return body !== undefined && !(body.kind === 'object' && body.projection === true) && !descriptorNeedsConversion(body, (held) => definitions[held]);
  }));
  const objectOnlyNeedsConversion = (descriptor: ModelConversionDescriptor, seen: Set<ModelConversionDescriptor> = new Set()): boolean => {
    if (seen.has(descriptor)) return false;
    seen.add(descriptor);
    if (descriptor.serde !== undefined || descriptor.kind === 'generated-model') return true;
    if (descriptor.kind === 'object' && descriptor.projection === true) return true;
    if (descriptor.kind === 'reference') {
      if (descriptor.construct === true) return true;
      if (siblingObjectNames.has(descriptor.name) || classModelNames.has(descriptor.name)) return true;
      const target = definitions[descriptor.name];
      return target === undefined ? true : objectOnlyNeedsConversion(target, seen);
    }
    if (descriptor.kind === 'object' && patternSchemas(descriptor).some(({ schema }) => schema !== undefined && objectOnlyNeedsConversion(schema, seen))) return true;
    return childDescriptors(descriptor).some((child) => objectOnlyNeedsConversion(child, seen));
  };
  const identityObjectOnly = new Set([...objectOnlyNames].filter((name) => {
    const body = definitions[name];
    return body !== undefined && !(body.kind === 'object' && body.projection === true) && !objectOnlyNeedsConversion(body);
  }));
  const serdeBindings = [...registry.serde.values()].sort((left, right) => compareText(left.id, right.id));
  const serdeNames = new Map<string, { readonly serialize: string; readonly deserialize: string }>();
  serdeBindings.forEach((binding, index) => serdeNames.set(binding.id, {
    serialize: `__golemSerialize${index}`,
    deserialize: `__golemDeserialize${index}`,
  }));
  const imports = buildFileImports(
    output, graph, schemaGraph, siblingObjects,
    serdeBindings, serdeNames, classEntries, classNames,
  );
  return {
    source, output, checker, profile, siblingCodecs, appOutputs, codecData, ...(validatorEnhancer === undefined ? {} : { validatorEnhancer }), sdkNodes: sdkNodeCodecs(appOutputs.sdkCodecs, output, profile.validation), graph, schemaGraph,
    local, localNames, fileLocalNames, classModelNames, objectOnlyNames, siblingObjects, siblingObjectNames,
    linkedByName, projectionNames, identityProjections, identityObjectOnly, imports,
    serdeBindings, serdeNames,
  };
}

/** The names a type text takes from other modules (see `descriptorType`). */
function typeNamesOf(context: EmitContext): TypeNames {
  const { imports } = context;
  return {
    classValue: (key) => imports.classValues.get(key),
    modelType: (name, suffix) => modelType(context, name, suffix),
    sdkNodeType: (codecId, suffix) => context.sdkNodes.type(codecId, suffix),
  };
}

/** `<name><suffix>`: the part imported from the companion of the file that holds the model, or the local name. */
function modelType(context: EmitContext, name: string, suffix: 'JSON' | 'Init' | 'Fields'): Code {
  if (context.classModelNames.has(name)) return code`unknown`;
  const fromSibling = context.imports.siblingTypes.get(name)?.[suffix];
  return fromSibling ?? identifier(`${name}${suffix}`);
}

/** The type of a descriptor in this file's generated types. */
function typeOf(context: EmitContext, descriptor: ModelConversionDescriptor, mode: 'model' | 'wire' | 'init'): Code {
  return descriptorType(descriptor, mode, typeNamesOf(context));
}

function serdeExpression(context: EmitContext, id: string, direction: 'serialize' | 'deserialize', value: Code): Code {
  const names = context.serdeNames.get(id);
  if (names === undefined) throw new Error(`The generated model file of ${displayPath(context.source)} has no ${direction} function for the serde id ${JSON.stringify(id)}.`);
  return code`${identifier(names[direction])}(${value})`;
}

/** The serde functions of the file in both directions. */
function serdeResolver(context: EmitContext): SerdeResolver {
  return {
    deserialize: (serde, value) => serdeExpression(context, serde.id, 'deserialize', value),
    serialize: (serde, value) => serdeExpression(context, serde.id, 'serialize', value),
  };
}

/** The functions that write one projection: it shares them with every projection of the same shape (`representative`). */
interface ProjectionHelper {
  readonly representative: string;
  readonly decode: Helper;
  readonly init: Helper;
}

/** How a model, by name, converts from JSON in the expressions of this file. */
interface ModelResolvers {
  readonly fromAny: (id: string) => FromJsonModelResolver;
}

/** The record that a projection function reads its fields from: the walker takes it as an input and the function binds it to `data`. */
const DATA = inputSlot('data', 'name', true);

/** The descriptor of a model of the job; every emitted model has one. */
function descriptorOf(definitions: Readonly<Record<string, ModelConversionDescriptor>>, name: string): ModelConversionDescriptor {
  const descriptor = definitions[name];
  if (!descriptor) throw new Error(`Internal error: no descriptor for model "${name}".`);
  return descriptor;
}

/** A model name that no model of the file, no sibling and no import names: the graph holds no model for it. */
function unknownModel(id: string): never {
  throw new Error(`Internal error: no model "${id}" for the generated file.`);
}

function resolveClassModel(codecId: string, baseClass?: Code): FromJsonModelResolver {
  const lookup = code`${rt.serde.requireIModelClass}(${literal(codecId)})`;
  const ctor = code`(${lookup} as unknown as new (values?: unknown) => object)`;
  return {
    className: baseClass ?? lookup,
    decode: (value) => code`${rt.conversion.decodeGeneratedModelTrusted}(${lookup}, ${value})`,
    fromInit: (value) => code`new ${ctor}(${value})`,
  };
}

function modelResolvers(context: EmitContext, helpers: ReadonlyMap<string, ProjectionHelper>): ModelResolvers {
  const projectionHelper = (name: string): ProjectionHelper => {
    const found = helpers.get(name);
    if (!found) throw new Error(`Generated projection functions are missing: ${name}`);
    return found;
  };
  const resolveProjection = (name: string): FromJsonModelResolver => ({
    className: identifier('Object'),
    ...(context.identityProjections.has(name) || context.identityObjectOnly.has(name) ? { identity: true as const } : {}),
    decode: value => code`${helperName(projectionHelper(name).decode)}(${value})`,
    fromInit: value => code`${helperName(projectionHelper(name).init)}(${value})`,
  });
  const resolveSiblingObject = (name: string): FromJsonModelResolver => {
    const functions = context.imports.siblingTypes.get(name);
    if (!functions) throw new Error(`Generated sibling codec is missing: ${name}`);
    return {
      className: identifier('Object'),
      decode: (value) => code`${functions.decode}(${value})`,
      fromInit: (value) => code`${functions.init}(${value})`,
    };
  };
  // A node of a golem-mode SDK: it converts with the node codec the SDK's codecs file exports. The model's validators have checked the
  // whole value, and a value in model form needs no conversion.
  const resolveSdkNode = (codecs: NestedImportedSerde): FromJsonModelResolver => ({
    className: identifier('Object'),
    plain: true,
    ...(codecs.sequence ? { sequence: true as const } : {}),
    decode: (value) => code`${codecs.fromWire}(${value}, { validate: false })`,
    fromInit: (value) => value,
  });
  const resolveAny = (id: string): FromJsonModelResolver => {
    const sdkNode = context.sdkNodes.find(id);
    if (sdkNode !== undefined) return resolveSdkNode(sdkNode);
    if (context.projectionNames.has(id)) return resolveProjection(id);
    if (context.siblingObjectNames.has(id)) return resolveSiblingObject(id);
    if (context.fileLocalNames.has(id)) {
      const codecId = context.schemaGraph.nodeFor(descriptorOf(context.graph.definitions, id), id)?.codecId;
      if (!codecId) return unknownModel(id);
      return resolveClassModel(codecId, identifier(modelBaseExportName(codecId)));
    }
    if (context.classModelNames.has(id)) {
      const node = siblingNodeOf(context.schemaGraph, id);
      if (!node) return unknownModel(id);
      return resolveClassModel(node.codecId, context.imports.siblingBases.get(node.codecId));
    }
    return unknownModel(id);
  };
  // The graph node of a model says whether it is a recursive array alias, which a union tells from an object by its shape.
  const fromAny = (id: string): FromJsonModelResolver => {
    const model = resolveAny(id);
    return nodeHoldsSequence(context.schemaGraph.nodeFor({ kind: 'reference', name: id }, id)) ? { ...model, sequence: true } : model;
  };
  return { fromAny };
}

/** The conversion expressions of one projection. */
interface ProjectionExpressions {
  readonly decode: Code;
  readonly init: Code;
}

function projectionExpressionsOf(context: EmitContext, resolvers: ModelResolvers, name: string): ProjectionExpressions {
  if (context.identityObjectOnly.has(name)) {
    return { decode: identifier('data'), init: identifier('data') };
  }
  const descriptor = context.graph.definitions[name];
  const serde = serdeResolver(context);
  const data = (expression: Code): Code => bindInput(expression, DATA, identifier('data'));
  return {
    decode: data(emitModelFromJSON(descriptor, inputOf(DATA), resolvers.fromAny, serde, { hoist: true })),
    init: data(emitModelFromInit(descriptor, inputOf(DATA), resolvers.fromAny, { hoist: true })),
  };
}

/** The projections of this file: the functions of each, and the expressions of the ones that write a function. */
interface Projections {
  readonly helpers: ReadonlyMap<string, ProjectionHelper>;
}

/** Projections of the same shape (types and expressions) share the functions of the first of them. */
function buildProjections(context: EmitContext): Projections {
  const { projectionNames } = context;
  const { definitions } = context.graph;
  // The functions of a projection are helpers: a file holds the ones its code calls. A definition reads the final expressions.
  const final = new Map<string, ProjectionExpressions>();
  const functions = new Map<string, ProjectionHelper>();
  const functionsOf = (name: string): ProjectionHelper => {
    const known = functions.get(name);
    if (known) return known;
    const fields = identifier(`${name}Fields`);
    const input = (): Code => definitions[name]?.kind === 'object'
      // A body that is not an object takes the value itself; only an object checks that the input is one.
      ? code`const data = ${rt.conversion.requireModelObject}(value, ${literal(name)});`
      : code`const data = value as Record<string, unknown>;`;
    const expressions = (): ProjectionExpressions => {
      const found = final.get(name);
      if (!found) throw new Error(`Generated projection expressions are missing: ${name}`);
      return found;
    };
    const decode: Helper = helper(`decode${name}`, () =>
      code`function ${identifier(`decode${name}`)}(value: unknown): ${fields} { ${input()} return (${expressions().decode}) as ${fields}; }`);
    const init: Helper = helper(`init${name}`, () => sameCode(expressions().init, expressions().decode)
      ? code`const ${identifier(`init${name}`)} = ${helperName(decode)};`
      : code`function ${identifier(`init${name}`)}(value: unknown): ${fields} { ${input()} return (${expressions().init}) as ${fields}; }`);
    const made = { representative: name, decode, init };
    functions.set(name, made);
    return made;
  };
  const helpersFor = (representatives: ReadonlyMap<string, string>): ReadonlyMap<string, ProjectionHelper> =>
    new Map([...representatives].map(([name, representative]) => [name, functionsOf(representative)] as const));
  const own = helpersFor(new Map([...projectionNames].map((name) => [name, name] as const)));
  const ownResolvers = modelResolvers(context, own);
  interface Shape { readonly name: string; readonly identity: boolean; readonly types: readonly Code[]; readonly expressions: ProjectionExpressions }
  const shapes: Shape[] = [];
  const representatives = new Map<string, string>();
  for (const name of projectionNames) {
    const expressions = projectionExpressionsOf(context, ownResolvers, name);
    const types = [typeOf(context, definitions[name], 'model'), typeOf(context, definitions[name], 'wire'), typeOf(context, definitions[name], 'init')];
    // An identity projection writes no functions, so it cannot stand for a projection that does (an object-only model of the same shape).
    const identity = context.identityProjections.has(name);
    const same = shapes.find((shape) => shape.identity === identity && types.every((type, index) => sameCode(type, shape.types[index]))
      && sameCode(expressions.decode, shape.expressions.decode) && sameCode(expressions.init, shape.expressions.init));
    if (!same) shapes.push({ name, identity, types, expressions });
    representatives.set(name, same?.name ?? name);
  }
  const helpers = helpersFor(representatives);
  const resolvers = modelResolvers(context, helpers);
  for (const [name, representative] of representatives) {
    if (representative === name) final.set(name, projectionExpressionsOf(context, resolvers, name));
  }
  return { helpers };
}

/** The conversion code of the fields of one model of this file. */
interface ModelFieldEmission {
  readonly specification: ModelSpecification;
  readonly fields: readonly ts.Symbol[];
  /** Module-level functions and constants that the conversions call. */
  readonly helpers: readonly Code[];
  readonly decode: readonly Code[];
  readonly init: readonly Code[];
}

/**
 * The statement of a model initializer that defines one declared field. A name that `self` already reaches (a setter, an accessor or a method of a
 * subclass prototype, or an `Object.prototype` member such as `__proto__`) goes through `defineModelProperty`, so no inherited setter runs and
 * the field is an own data property. Any other name is assigned at its own site, which V8 keeps monomorphic and much faster than the shared helper.
 */
const constructorWrite = (fieldName: string, name: Code, value: Code): Code =>
  fieldName in Object.prototype
    ? code`${rt.conversion.defineModelProperty}(self, ${name}, ${value});`
    : code`${name} in self ? ${rt.conversion.defineModelProperty}(self, ${name}, ${value}) : self[${name}] = ${value};`;

/** The name of the module-level function that converts one root field of a model. */
const rootHelperName = (model: string) => (index: number): string => `__convert_${model}_${index}_decode`;

function buildFieldEmissions(context: EmitContext, resolvers: ModelResolvers): ModelFieldEmission[] {
  const { checker } = context;
  const { definitions } = context.graph;
  const { fromAny: resolveFromAny } = resolvers;
  const serdeExpressionOf = (id: string, direction: 'serialize' | 'deserialize', value: Code): Code => serdeExpression(context, id, direction, value);
  return context.local.map((specification) => {
    const definition = definitions[specification.name];
    assertRootHasFields(specification, definition);
    // Phantom tag members are part of the type-level intersection and must
    // remain in the root descriptor, but they are not model fields.  Emitting
    // them would make conversion look for descriptors that intentionally do
    // not exist.
    const fields = checker.getPropertiesOfType(specification.fieldsType).filter((field) =>
      definition.kind === 'object'
        ? Object.prototype.hasOwnProperty.call(definition.properties, field.getName())
        : !isGeneratedBrandKey(checker, field) && !isGolemTagKey(checker, field),
    );
    const descriptors = definition.kind === 'object'
      ? new Map(Object.entries(definition.properties))
      : fieldDescriptors(checker, specification, context.graph.describe, fields);
    const helpers: Code[] = [];
    const decode: Code[] = [];
    const init: Code[] = [];
    const decodeCaptures: [key: string, local: Code][] = [];
    const initCaptures: [key: string, local: Code][] = [];
    for (const [index, field] of fields.entries()) {
      const name = literal(field.getName());
      const initialized = localCode('converted', index);
      // The JSON view, read once into a local by one Object.keys pass. Decode reads the own copy in `result`, so a
      // getter of the input runs once.
      const input = localCode('value', index);
      const descriptor = descriptors.get(field.getName());
      if (!descriptor) throw new Error(`Missing descriptor for field ${field.getName()}.`);
      const emitDecode = (value: Code): Code => emitModelFromJSON(
        descriptor,
        value,
        resolveFromAny,
        {
          deserialize: (serde, value) => serdeExpressionOf(serde.id, 'deserialize', value),
          serialize: (_serde, value) => value,
        },
        { hoist: true },
      );
      const fromInit = emitModelFromInit(descriptor, input, resolveFromAny, { hoist: true });
      const converted = wrapRootConversion(helpers, rootHelperName(specification.name), name, input, emitDecode, code`unknown`);
      if (!sameCode(converted, input)) {
        decodeCaptures.push([field.getName(), input]);
        decode.push(code`  if (${input} !== undefined) ${rt.conversion.defineModelProperty}(result, ${name}, ${converted});`);
      }
      initCaptures.push([field.getName(), input]);
      init.push(sameCode(fromInit, input)
        ? code`    if (${input} !== undefined) ${constructorWrite(field.getName(), name, input)}`
        : code`    if (${input} !== undefined) { const ${initialized} = ${fromInit}; ${constructorWrite(field.getName(), name, initialized)} }`);
    }
    if (decodeCaptures.length > 0) decode.unshift(code`  ${presentKeysCode(identifier('result'), decodeCaptures, { declare: (local) => code`${local}: unknown` })}`);
    if (initCaptures.length > 0) {
      init.unshift(code`    ${presentKeysCode(identifier('input'), initCaptures, { declare: (local) => code`${local}: unknown` })}`);
    }
    // A model with a dynamic map (an index signature) keeps the keys outside its fields as data: the constructor and
    // decode convert them, each by the conversion of the map value. An additionalProperties tag
    // does the same with the value type V of the tag, or keeps the values as they are when V is unknown or any, and the
    // generated types have no index signature for it. A default-open model has no map and writes its declared fields only.
    const mapDefinition = definitions[specification.name];
    const mapSchema = mapDefinition?.kind === 'object' ? mapDefinition.additionalProperties : undefined;
    const declaredMap = mapDefinition?.kind === 'object' && mapDefinition.additionalPropertiesDeclared === true;
    const mapValue: ModelConversionDescriptor | undefined = typeof mapSchema === 'object' ? mapSchema
      : declaredMap ? { kind: 'unknown' } : undefined;
    const patterns = mapDefinition?.kind === 'object' ? patternSchemas(mapDefinition) : [];
    if (mapValue || patterns.length > 0) {
      const known = identifier(`__knownKeys_${specification.name}`);
      helpers.push(code`const ${known}: ReadonlySet<string> = new Set<string>([${join(fields.map((field) => literal(field.getName())), code`, `)}]);`);
      const serde = serdeResolver(context);
      const patternBindings = patterns.map(({ pattern, schema }, index) => {
        const regex = identifier(`__pattern_${specification.name}_${index}`);
        helpers.push(code`const ${regex} = /*#__PURE__*/ new RegExp(${literal(pattern)}, 'u');`);
        const decodeValue = schema !== undefined
          ? wrapRootConversion(helpers, rootHelperName(specification.name), identifier('key'), identifier('value'), (value) => emitModelFromJSON(schema, value, resolveFromAny, { ...serde, serialize: (_id, value) => value }, { hoist: true }), code`unknown`)
          : identifier('value');
        const initValue = schema !== undefined
          ? emitModelFromInit(schema, identifier('value'), resolveFromAny, { hoist: true })
          : identifier('value');
        return { regex, decodeValue, decodeChanged: !sameCode(decodeValue, identifier('value')), initValue };
      });
      const decodeMapValue = mapValue
        ? wrapRootConversion(helpers, rootHelperName(specification.name), identifier('key'), identifier('value'), (value) => emitModelFromJSON(mapValue, value, resolveFromAny, { ...serde, serialize: (_id, value) => value }, { hoist: true }), code`unknown`)
        : undefined;
      const initMapValue = mapValue ? emitModelFromInit(mapValue, identifier('value'), resolveFromAny, { hoist: true }) : undefined;
      const mapDecodeChanged = decodeMapValue !== undefined && !sameCode(decodeMapValue, identifier('value'));
      if (mapDecodeChanged || patternBindings.some(({ decodeChanged }) => decodeChanged)) {
        const decodeArms = join([
          ...patternBindings.map(({ regex, decodeValue, decodeChanged }) => decodeChanged
            ? code`if (${regex}.test(key)) { ${rt.conversion.defineModelProperty}(result, key, ${decodeValue}); continue; }`
            : code`if (${regex}.test(key)) continue;`),
          ...(mapDecodeChanged ? [code`${rt.conversion.defineModelProperty}(result, key, ${decodeMapValue});`] : []),
        ], code` `);
        decode.push(code`  for (const key of Object.keys(result)) if (!${known}.has(key)) { const value = result[key]; if (value === undefined) continue; ${decodeArms} }`);
      }
      const initArms = join([
        ...patternBindings.map(({ regex, initValue }) => code`if (${regex}.test(key)) { ${rt.conversion.defineModelProperty}(self, key, ${initValue}); continue; }`),
        ...(initMapValue !== undefined ? [code`${rt.conversion.defineModelProperty}(self, key, ${initMapValue});`] : []),
      ], code` `);
      init.push(code`    for (const key of Object.keys(input)) if (!${known}.has(key)) { const value = input[key]; if (value === undefined) continue; ${initArms} }`);
    }
    if (initCaptures.length > 0 || mapValue || patterns.length > 0) {
      init.unshift(code`    const input = ${rt.conversion.recordOrUndefined}(values); if (!input) return;`);
    }
    return { specification, fields, helpers, decode, init };
  });
}

/** The lines of the `enhanceValidator` property of a class model: the enhancer that an extension offers, when the app validates the model. */
function validatorEnhancerLines(context: EmitContext, specification: ModelSpecification): readonly Code[] {
  return context.validatorEnhancer !== undefined && (specification.validation ?? context.profile.validation) !== false ? [code`  enhanceValidator: ${context.validatorEnhancer},`] : [];
}

const BLANK = code``;


/** The serde functions the file calls: each import, typed `unknown` to `unknown`. */
function emitSerdeFunctions(context: EmitContext): Piece[] {
  if (context.serdeBindings.length === 0) return [];
  return [
    ...context.serdeBindings.flatMap((binding) => {
      const names = context.serdeNames.get(binding.id);
      const imported = context.imports.serde.get(binding.id);
      return names && imported ? [
        code`const ${identifier(names.serialize)} = ${imported.serialize} as (value: unknown) => unknown;`,
        code`const ${identifier(names.deserialize)} = ${wireCheckedDeserializer(binding, code`${imported.deserialize} as (value: unknown) => unknown`)};`,
      ] : [];
    }),
    BLANK,
  ];
}

/** The types, and the conversion functions, of the models that are not classes of this file. */
function emitProjectionTypes(context: EmitContext, projections: Projections): Piece[] {
  const lines: Piece[] = [];
  const { definitions } = context.graph;
  const initTypes = new Map<string, Code>();
  for (const [name, functions] of projections.helpers) {
    const descriptor = definitions[name];
    const representative = functions.representative;
    const own = representative === name;
    initTypes.set(name, own ? typeOf(context, descriptor, 'init') : identifier(`${representative}Init`));
  }
  // Only exported object-only models publish `*Init` types; emit internal `*Init` aliases only when an exported `*Init` reaches them.
  const neededInits = new Set<string>(context.objectOnlyNames);
  let growing = true;
  while (growing) {
    growing = false;
    for (const active of [...neededInits]) {
      const body = initTypes.get(active);
      if (!body) continue;
      const rendered = render(body);
      for (const candidate of projections.helpers.keys()) {
        if (!neededInits.has(candidate) && rendered.includes(`${candidate}Init`)) {
          neededInits.add(candidate);
          growing = true;
        }
      }
    }
  }
  for (const [name, functions] of projections.helpers) {
    const descriptor = definitions[name];
    const representative = functions.representative;
    const own = representative === name;
    const isExported = context.objectOnlyNames.has(name);
    const exported = isExported ? code`export ` : code``;
    const typeName = (suffix: 'Fields' | 'JSON' | 'Init'): Code => identifier(`${name}${suffix}`);
    const typeFor = (mode: 'model' | 'wire' | 'init', suffix: 'Fields' | 'JSON' | 'Init'): Code =>
      own ? typeOf(context, descriptor, mode) : identifier(`${representative}${suffix}`);
    lines.push(
      code`${exported}type ${typeName('Fields')} = ${typeFor('model', 'Fields')};`,
      code`${exported}type ${typeName('JSON')} = ${typeFor('wire', 'JSON')};`,
      ...(neededInits.has(name) ? [code`${exported}type ${typeName('Init')} = ${typeFor('init', 'Init')};`] : []),
      ...(own && !context.identityProjections.has(name) ? [functions.decode, functions.init] : []),
      BLANK,
    );
  }
  return lines;
}

/** A companion of another source converts the object-only models of this file with these exports. */
function emitObjectHelperExports(context: EmitContext, helpers: ReadonlyMap<string, ProjectionHelper>): Piece[] {
  const lines: Piece[] = [];
  for (const name of context.objectOnlyNames) {
    if (!context.fileLocalNames.has(name)) continue;
    const codecId = context.schemaGraph.nodeFor(descriptorOf(context.graph.definitions, name), name)?.codecId;
    const functions = helpers.get(name);
    if (!codecId || !functions) continue;
    lines.push(
      code`export { ${helperName(functions.decode)} as ${identifier(objectHelperExportName('decode', codecId))}, ${helperName(functions.init)} as ${identifier(objectHelperExportName('init', codecId))} };`,
      BLANK,
    );
  }
  return lines;
}

/** One class model: its decode helper and runtime model-base registration. */
function emitClassModel(context: EmitContext, emission: ModelFieldEmission): Piece[] {
  const { specification, fields, helpers, decode: decodeFields, init: initFields } = emission;
  const { schemaGraph, profile } = context;
  const fieldNames = fields.map((field) => field.getName());
  const definition = descriptorOf(context.graph.definitions, specification.name);
  const node = schemaGraph.nodeFor(definition, specification.name);
  if (!node) throw new Error(`Internal error: no schema node for model "${specification.name}".`);
  const codecId = literal(node.codecId);
  const decodeModel = identifier(`decode${specification.name}Model`);
  const decodeHelper = decodeFields.length > 0
    ? [
      code`function ${decodeModel}(constructor: ${rtType.model.GeneratedModelConstructor}, json: unknown): object {`,
      code`  const values = ${rt.conversion.requireModelObject}(json, ${literal(specification.name)});`,
      code`  const result: Record<string, unknown> = { ...values };`,
      ...decodeFields,
      code`  return ${rt.conversion.constructModel}(constructor, result) as object;`,
      code`}`,
      BLANK,
    ]
    : [];
  const decodeProperty = decodeFields.length > 0
    ? code`  decode: ${decodeModel},`
    : code`  decode: (constructor, json) => ${rt.conversion.constructModel}(constructor, ${rt.conversion.requireModelObject}(json, ${literal(specification.name)})) as object,`;
  return [
    ...helpers.flatMap((each) => [each, BLANK]),
    ...decodeHelper,
    code`export const ${identifier(modelBaseExportName(node.codecId))} = ${rt.serde.registerModelBase}(${codecId}, {`,
    code`  fields: [${join(fieldNames.map((name) => literal(name)), code`, `)}],`,
    code`  init: (${initFields.length ? code`self, values` : code`_self, _values`}) => {`,
    ...initFields,
    code`  },`,
    decodeProperty,
    code`  profile: { validation: ${literal(specification.validation ?? profile.validation)} },`,
    ...validatorEnhancerLines(context, specification),
    // A model with a dynamic map, or an explicit additionalProperties true, has no program state: the keys outside its
    // fields are data. A closed model with patternProperties keeps matching keys as data while other own keys stay program state.
    ...(definition.kind === 'object' && extraKeyValues(definition) !== undefined
      ? [code`  additionalProperties: true,`]
      : definition.kind === 'object' && patternSchemas(definition).length > 0
        ? [code`  patternProperties: [${join(patternSchemas(definition).map(({ pattern }) => literal(pattern)), code`, `)}],`]
        : []),
    code`});`,
    BLANK,
  ];
}

/** The class models of this file; a model that is not a class writes no code here. */
function emitClassModels(context: EmitContext, emissions: readonly ModelFieldEmission[]): Piece[] {
  const lines: Piece[] = [];
  for (const emission of emissions) {
    const collision = emission.fields.map((field) => field.getName()).find((name) => RESERVED_MODEL_MEMBERS.includes(name));
    if (collision) {
      throw new Error(`Model ${emission.specification.name} field "${collision}" collides with a generated API member.`);
    }
    if (emission.specification.emitClass) lines.push(...emitClassModel(context, emission));
  }
  return lines;
}

/**
 * The codecs of this file. `sources` are the modules the codecs name besides the file's own: the validators they call
 * and the wire stringify functions of sibling codecs. `lines` end the file.
 */
interface CodecSection {
  readonly sources: readonly ImportSource[];
  readonly lines: readonly Code[];
}

function emitCodecSection(context: EmitContext): CodecSection {
  const { output, schemaGraph, appOutputs, profile, graph } = context;
  const { definitions } = graph;
  const { localNames } = context;
  const { siblingWire, siblingRecursion } = context.siblingCodecs;
  // A node carries the short name of its model (`A$` and `A_` are both `A_`); the codec id tells which model the source wrote.
  const sourceNames = new Map<string, string>();
  for (const name of Object.keys(definitions)) {
    const codecId = schemaGraph.nodeFor(descriptorOf(definitions, name), name)?.codecId;
    if (codecId !== undefined && !sourceNames.has(codecId)) sourceNames.set(codecId, name);
  }
  const sourceName = (node: SchemaNode): string => sourceNames.get(node.codecId) ?? node.name;
  const specByName = new Map(graph.emitted.map((specification) => [specification.name, specification] as const));
  const classCountsFor = (short: string, className: string): { readonly totalForId: number; readonly sameNameCount: number; readonly specFile: string | undefined } => {
    const spec = specByName.get(short);
    const programCount = spec ? appOutputs.programModelClasses?.get(spec) : undefined;
    if (programCount !== undefined) {
      return {
        totalForId: programCount.totalForId,
        sameNameCount: programCount.byName.get(className) ?? 0,
        specFile: spec?.sourceFile.fileName,
      };
    }
    const linked = context.linkedByName.get(short) ?? [];
    return {
      totalForId: linked.length,
      sameNameCount: linked.filter((item) => item === className).length,
      specFile: spec?.sourceFile.fileName,
    };
  };
  const nestedConstruct = (name: string, className?: string, classFile?: string): Code => {
    const node = [...schemaGraph.nodes.values()].find((item) => item.codecId === name || item.name === name);
    const short = node === undefined ? name : sourceName(node);
    const id = node?.codecId ?? name;
    // A model with several linked classes registers each under `<id>#<class>` (or `<id>#<hash>:<class>` across files).
    if (className !== undefined) {
      const counts = classCountsFor(short, className);
      if (counts.totalForId > 1) {
        const file = classFile ?? counts.specFile ?? context.source;
        const root = appOutputs.root ?? graph.identityRoot;
        const key = modelClassRegistrationKey(
          id,
          className,
          portableRelativeFilename(canonicalPath(file), canonicalPath(root)),
          counts,
        );
        return code`${rt.serde.requireIModelClass}(${literal(key)})`;
      }
    }
    return code`${rt.serde.requireIModelClass}(${literal(id)})`;
  };
  // The validators the codecs use: the model file imports those and no others.
  const validators = appOutputs.validators;
  const validatorsSource = validators ? new ImportSource(sourceImportPath(validators.module, output)) : undefined;
  const validatorNames = validators && validatorsSource
    ? new Map([...new Set([...validators.exports.values(), ...validators.fastExports.values(), ...[...validators.passExports.values()].flatMap(({ structure, predicates }) => [structure, predicates])])].sort().map((name) => [name, validatorsSource.name(name)] as const))
    : new Map<string, Code>();
  // Wire stringify functions of sibling codecs this module writes, imported from the companion of each.
  const siblingWires = new Map<string, Code>();
  // The strip plans of sibling codecs, imported from the companion of each by the same rule.
  const siblingStrips = new Map<string, Code>();
  const siblingWireSources: ImportSource[] = [];
  for (const sibling of graph.siblings) {
    const node = siblingNodeOf(schemaGraph, sibling.name);
    if (!node) continue;
    const wireSource = new ImportSource(sourceImportPath(companionOfSpecification(sibling), output));
    siblingWires.set(node.codecId, wireSource.name(wireStringifyExportName(node.codecId)));
    siblingStrips.set(node.codecId, wireSource.name(stripPlanName(node.codecId)));
    siblingWireSources.push(wireSource);
  }
  const hasProjectionTypes = (node: SchemaNode): boolean => {
    const name = sourceName(node);
    return (Object.hasOwn(definitions, name) || localNames.has(name)) && !context.classModelNames.has(name);
  };
  const codecRuntime = emitCodecRuntimeCode(
    schemaGraph,
    {
      validationLevel: profile.validation,
      nestedImportedSerde: context.sdkNodes.find,
      importedStripPlan: (codecId) => siblingStrips.get(codecId) ?? context.sdkNodes.stripPlan(codecId),
      exportStripPlans: true,
      ...(validators ? {
        validatorName: (id: string) => {
          const name = validators.exports.get(id);
          if (name === undefined) throw new Error(`The generated validators module has no validator for ${JSON.stringify(id)}.`);
          return validatorNames.get(name) ?? identifier(name);
        },
        fastCheckName: (id: string) => {
          const name = validators.fastExports.get(id);
          return name === undefined ? undefined : validatorNames.get(name) ?? identifier(name);
        },
        passCheckNames: (id: string) => {
          const names = validators.passExports.get(id);
          return names === undefined ? undefined : { structure: validatorNames.get(names.structure) ?? identifier(names.structure), predicates: validatorNames.get(names.predicates) ?? identifier(names.predicates) };
        },
      } : {}),
      // Type analysis flattens object intersections, so golem-model has no declared bases.
      modelBases: { basesOf: () => [] },
      ...(context.codecData ? { codecData: context.codecData } : {}),
      serde: serdeResolver(context),
      nestedConstruct,
      nestedBase: (name: string, className?: string, _classFile?: string): Code | undefined => {
        const node = [...schemaGraph.nodes.values()].find((item) => item.codecId === name || item.name === name);
        if (!node) return undefined;
        const short = sourceName(node);
        if (className !== undefined && classCountsFor(short, className).totalForId > 1) {
          return undefined;
        }
        if (context.fileLocalNames.has(short) && !context.objectOnlyNames.has(short)) {
          return identifier(modelBaseExportName(node.codecId));
        }
        return context.imports.siblingBases.get(node.codecId);
      },
      modelClassName: (node) => localNames.has(sourceName(node)) ? sourceName(node) : undefined,
      siblingWireName: (codecId) => siblingWires.get(codecId) ?? identifier(wireStringifyExportName(codecId)),
      wireType: (node) => hasProjectionTypes(node) ? modelType(context, sourceName(node), 'JSON') : undefined,
      fieldsType: (node) => hasProjectionTypes(node) ? modelType(context, sourceName(node), 'Fields') : undefined,
      // A derived projection (an Omit, Pick or alias of a model) is not a model the user declared; other files reach it by codec id.
      privateCodec: (node) => Object.hasOwn(definitions, sourceName(node)) && !localNames.has(sourceName(node)),
      ...(siblingWire ? { siblingWire } : {}),
      ...(siblingRecursion ? { siblingRecursion } : {}),
      exportWireStringify: (node) => writesWireStringify(node, profile.validation),
    },
  );
  return {
    sources: [...(validatorsSource ? [validatorsSource] : []), ...siblingWireSources, ...context.sdkNodes.sources],
    lines: [
      codecRuntime,
    ],
  };
}

/** The runtime modules of a model file and the order of the names in each import line; the package modules of the extensions that filled its hooks follow the core modules. */
const IMPORT_OPTIONS: ImportOptions = {
  typeNames: 'inline',
  order: MODEL_IMPORT_ORDER,
};
const RUNTIME_MODULES = ['model', 'conversion', 'serde', 'temporal'] as const;

/** Writes the model file of one source: one section after another, in the order of the file. */
export function emitSource(
  source: string,
  output: string,
  checker: ts.TypeChecker,
  specifications: readonly ModelSpecification[],
  profile: GolemProfile,
  graph: SourceModelGraph,
  preparedSchemaGraph?: SchemaGraph,
  siblingCodecs: SiblingCodecOptions = {},
  appOutputs: AppOutputs = {},
  codecData?: CodecDataCallback,
  validatorEnhancer?: Code,
): string | undefined {
  const context = buildEmitContext(source, output, checker, specifications, profile, graph, preparedSchemaGraph, siblingCodecs, appOutputs, codecData, validatorEnhancer);
  const projections = buildProjections(context);
  const emissions = buildFieldEmissions(context, modelResolvers(context, projections.helpers));
  const codecs = emitCodecSection(context);
  const pieces: Piece[] = [
    ...emitSerdeFunctions(context),
    ...emitProjectionTypes(context, projections),
    ...emitObjectHelperExports(context, projections.helpers),
    ...emitClassModels(context, emissions),
    ...codecs.lines,
    ...context.sdkNodes.typeAliases((descriptor, mode) => typeOf(context, descriptor, mode)),
  ];
  // What the file calls decides its imports and which helpers it defines: a helper stands where its definition goes.
  const calls = join(pieces.filter(isCode), code`\n`);
  const extensionModules = packageKeysOf(calls);
  const runtimeLines = runtimeLinesOf(calls, { ...IMPORT_OPTIONS, modules: [...RUNTIME_MODULES, ...extensionModules] });
  const otherSources = [...codecs.sources, ...context.imports.classSources, ...context.imports.sources];
  const lines: readonly Code[] = [
    blockComment(`Generated by @exprtlabs/golem-model ${PACKAGE_VERSION}. Do not edit.`),
    ...fileImports(calls, codecs.sources, { quote: '"', elsewhere: otherSources }),
    ...runtimeLines('model', 'conversion'),
    ...fileImports(calls, context.imports.classSources, { quote: '"', elsewhere: otherSources }),
    ...runtimeLines('serde', 'temporal', ...extensionModules),
    ...context.imports.siblingCompanions,
    ...fileImports(calls, context.imports.sources, { quote: '"', elsewhere: otherSources }),
    BLANK,
    ...placeHelpers(calls, pieces, MODULE_CONSTANT_HELPERS),
  ];
  return render(code`${join(lines, code`\n`)}\n`);
}
