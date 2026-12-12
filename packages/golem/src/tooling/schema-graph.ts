/**
 * Intern schema descriptors into a dependency graph so stringify, parse, and
 * validation compile once per node and compose by call / $ref.
 */

import { assertNever } from '../assert-never.js';
import type { ModelTypeDescriptor } from '../model-registry.js';
import {
  canonicalDescriptorKey,
  constraintSchemaValues,
  GENERATED_MODEL_SCHEMA_REF_PREFIX,
  mapConstraintSchemaValues,
  schemaForDescriptor,
  serdeWireDescriptor,
  serdeWithWire,
  type ConstraintSchemaValue,
  type JsonSchema,
  type ModelConstraint,
} from './schema.js';
import { canonicalSchemaKey } from './canonical-schema-key.js';
import { compareText, type GolemProfile, type StringGuardApplyOn } from './generator-core.js';

export type SchemaNodeKind = 'object' | 'array' | 'tuple' | 'union' | 'intersection' | 'scalar' | 'reference';

export interface SchemaNode {
  readonly id: string;
  /** Human export name (`Payment`). */
  readonly name: string;
  /** Runtime codec / validator id (`Payment_a3f2c91b`). */
  readonly codecId: string;
  readonly descriptor: ModelTypeDescriptor;
  /** Wire JSON Schema (TSerde deserialize-param / encode output). */
  readonly jsonSchema: JsonSchema;
  /** Model JSON Schema (I* field / serialize-param). Used by validate<T>. */
  readonly modelJsonSchema: JsonSchema;
  /** True when interned wire and model schemas are the same node. */
  readonly sameSchema: boolean;
  /** What parse checks after decoding (`Id#model-only`); absent when nothing is left. */
  readonly modelOnlyJsonSchema?: JsonSchema;
  /** What stringify checks after encoding (`Id#wire-only`); absent when nothing is left. */
  readonly wireOnlyJsonSchema?: JsonSchema;
  readonly edges: readonly string[];
  readonly emitClass: boolean;
  /**
   * Resolved per-declaration validation level, never above the project's. `undefined` inherits the emit
   * profile. `false` stubs `validate${id}` and parent schemas do not `$ref`
   * this node as if it had a validator. `'sanity'` checks the shape only (the schemas keep every limit).
   */
  readonly validation?: GolemProfile['validation'];
  readonly kind: SchemaNodeKind;
  /**
   * A model another generated module of the same job emits, by its known
   * codec id. Its schema is referenced by id; its code is not emitted here.
   */
  readonly siblingCodec?: true;
  /** An unnamed object type; model companions keep its codec functions module-private. */
  readonly anonymous?: true;
}

/** Whether a node holds an array or tuple (a recursive array alias is a named node, not written inline). A node that holds anything else, or no node at all, does not. */
export function nodeHoldsSequence(node: SchemaNode | undefined): boolean {
  const body = node?.descriptor;
  return body?.kind === 'array' || body?.kind === 'tuple';
}

/**
 * The `patternProperties` of an object: each pattern with the descriptor of its schema. The schema of a pattern is a descriptor, or a
 * boolean or a keyword object that holds no model, which has none here.
 */
export function patternSchemas(object: Extract<ModelTypeDescriptor, { readonly kind: 'object' }>): readonly { readonly pattern: string; readonly schema: ModelTypeDescriptor | undefined }[] {
  return (object.constraints ?? []).flatMap((constraint) => constraint.kind === 'patternProperties'
    ? [{ pattern: constraint.pattern, schema: typeof constraint.schema === 'object' && constraint.schema !== null && 'kind' in constraint.schema ? constraint.schema as ModelTypeDescriptor : undefined }]
    : []);
}

export interface SchemaGraph {
  readonly nodes: ReadonlyMap<string, SchemaNode>;
  readonly stringGuardId?: string;
  readonly stringGuardApplyOn?: StringGuardApplyOn;
  intern(
    descriptor: ModelTypeDescriptor,
    name?: string,
    emitClass?: boolean,
    validation?: GolemProfile['validation'],
  ): SchemaNode;
  /**
   * `constructs` selects the class or plain-object codec when one graph holds both
   * for a name and shape; without it, either matches.
   */
  nodeFor(descriptor: ModelTypeDescriptor, name?: string, constructs?: boolean): SchemaNode | undefined;
  /**
   * The node with a codec id. A reference node has no codec of its own and is skipped; when several nodes share an id, the one interned first is the node
   * the others were made from.
   */
  nodeByCodecId(codecId: string): SchemaNode | undefined;
  seal(): void;
  topo(): readonly SchemaNode[];
}

export interface SchemaGraphOptions {
  /** Where the interned models come from; part of every computed codec id. Defaults to `typescript`. */
  readonly codecSource?: CodecBuildIdentity['source'];
  /**
   * Codec ids fixed by the job, by model short name. A named model interned
   * here takes this id; a reference to a name this graph does not define is a
   * sibling codec with this id.
   */
  readonly codecIds?: ReadonlyMap<string, string>;
  /**
   * Codec ids fixed by the job for models this graph defines, by the name the source writes. Unlike `codecIds`, a reference to
   * one of these names is no sibling: it is the model of this graph.
   */
  readonly fixedIds?: ReadonlyMap<string, string>;
  /**
   * Codec ids and aliases of models emitted elsewhere (sibling companions,
   * SDK manifests) that publish `#model-only` / `#wire-only` schemas.
   */
  readonly externalResidualIds?: { readonly modelOnly: ReadonlySet<string>; readonly wireOnly: ReadonlySet<string> };
  /**
   * Codec ids and aliases of models emitted elsewhere that publish a `#wire` schema. A model that
   * reaches one is not `sameSchema`: its own wire check must read that model's wire form.
   */
  readonly externalWireIds?: ReadonlySet<string>;
  /**
   * The canonical keys of the unnamed object types some validating model of the job holds (see `anonymousShapeKeys`).
   * An unnamed type is one codec for every holder, so it validates when any holder does, whichever holder is interned first.
   */
  readonly validatedShapes?: ReadonlySet<string>;
  readonly stringGuardId?: string;
  readonly stringGuardApplyOn?: StringGuardApplyOn;
}

/**
 * The canonical keys of the unnamed structural types under `descriptor`, named types left out: each is one codec in its
 * graph, shared by every model that holds the shape.
 */
export function anonymousShapeKeys(descriptor: ModelTypeDescriptor, found: Set<string> = new Set()): ReadonlySet<string> {
  forEachHeldType(descriptor, (child) => {
    if (namedIdentity(child)) return;
    const key = canonicalDescriptorKey(child);
    if (found.has(key)) return;
    found.add(key);
    anonymousShapeKeys(child, found);
  });
  return found;
}

/**
 * Calls `visit` for each named or object type that `descriptor` holds, through arrays, tuples, unions, constraint
 * schemas and the wire form of each held type. It does not enter a type it visits; `visit` does.
 */
function forEachHeldType(descriptor: ModelTypeDescriptor, visit: (held: ModelTypeDescriptor) => void): void {
  const walk = (child: ModelTypeDescriptor): void => {
    if (namedIdentity(child) || structural(child)) visit(child);
    else for (const nested of childDescriptors(child)) walk(nested);
    const wire = serdeWireDescriptor(child.serde);
    if (wire && wire !== child) walk(wire);
  };
  for (const child of childDescriptors(descriptor)) walk(child);
  for (const constraint of descriptor.constraints ?? []) {
    for (const value of constraintSchemaValues(constraint)) {
      if (isTypeDescriptor(value)) walk(value);
    }
  }
}

function nodeKind(descriptor: ModelTypeDescriptor): SchemaNodeKind {
  switch (descriptor.kind) {
    case 'object': return 'object';
    case 'array': return 'array';
    case 'tuple': return 'tuple';
    case 'union': return 'union';
    case 'intersection': return 'intersection';
    case 'reference':
    case 'generated-model': return 'reference';
    case 'any': case 'bigint': case 'boolean': case 'class-value': case 'literal': case 'never': case 'null': case 'number': case 'string':
    case 'undefined': case 'unknown': return 'scalar';
    default: return assertNever(descriptor);
  }
}

function namedIdentity(descriptor: ModelTypeDescriptor): string | undefined {
  if (descriptor.kind === 'reference') return descriptor.name;
  if (descriptor.kind === 'generated-model') return descriptor.id;
  return undefined;
}

/** The descriptors held directly below `descriptor`: properties then the additional-properties value, items then the rest item, or variants. */
export function childDescriptors(descriptor: ModelTypeDescriptor): readonly ModelTypeDescriptor[] {
  switch (descriptor.kind) {
    case 'object': {
      const extra = typeof descriptor.additionalProperties === 'object'
        ? [descriptor.additionalProperties]
        : [];
      return [...Object.values(descriptor.properties), ...extra];
    }
    case 'array': return [descriptor.item];
    case 'tuple': return [
      ...descriptor.items,
      ...(descriptor.rest ? [descriptor.rest.item] : []),
    ];
    case 'union':
    case 'intersection': return descriptor.variants;
    case 'any': case 'bigint': case 'boolean': case 'class-value': case 'generated-model': case 'literal': case 'never': case 'null': case 'number':
    case 'reference': case 'string': case 'undefined': case 'unknown': return [];
    default: return assertNever(descriptor);
  }
}

function identifierFromName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/**
 * Codec ids for the models of a job whose names share a short name (`A$` and `A_`): the short name leads every codec id, so two
 * such models of one shape would share one id. Each of them takes `short_hash(name)`; a name that no other shares keeps its id.
 */
export function sharedShortNameIds(names: Iterable<string>): Map<string, string> {
  const byShort = new Map<string, Set<string>>();
  for (const name of names) byShort.set(codecShortName(name), (byShort.get(codecShortName(name)) ?? new Set()).add(name));
  return new Map([...byShort].flatMap(([short, group]) => group.size > 1 ? [...group].map((name) => [name, `${short}_${hash8(name)}`] as const) : []));
}

export function codecShortName(name: string): string {
  const segment = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
  const cleaned = segment.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/** FNV-1a 32-bit as 8 lowercase hex digits. Stable across Node and browsers. */
export function hash8(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export interface CodecShapeLookup {
  readonly codecId: (shortName: string) => string | undefined;
  readonly cycling: (shortName: string) => boolean;
}

type DescriptorOf<Kind extends ModelTypeDescriptor['kind']> = Extract<ModelTypeDescriptor, { readonly kind: Kind }>;

/**
 * The shape of a descriptor that a codec id hashes: the descriptor with each child a shape, a named type a bare `reference`, and
 * a type that is still being interned a `cycle`. A descriptor with no child is its own shape.
 */
type CodecShape =
  | Exclude<ModelTypeDescriptor, { readonly kind: 'object' | 'array' | 'tuple' | 'union' | 'intersection' }>
  | { readonly kind: 'cycle'; readonly name: string }
  | (Omit<DescriptorOf<'object'>, 'properties' | 'additionalProperties'> & {
    readonly properties: Readonly<Record<string, CodecShape>>;
    readonly additionalProperties: boolean | CodecShape;
  })
  | (Omit<DescriptorOf<'array'>, 'item'> & { readonly item: CodecShape })
  | (Omit<DescriptorOf<'tuple'>, 'items' | 'rest'> & {
    readonly items: readonly CodecShape[];
    readonly rest?: { readonly index: number; readonly item: CodecShape };
  })
  | (Omit<DescriptorOf<'union'>, 'variants'> & { readonly variants: readonly CodecShape[] })
  | (Omit<DescriptorOf<'intersection'>, 'variants'> & { readonly variants: readonly CodecShape[] });

function namedShapeName(descriptor: ModelTypeDescriptor): string | undefined {
  if (descriptor.kind === 'generated-model') return codecShortName(descriptor.id);
  if (descriptor.kind === 'reference') return codecShortName(descriptor.name);
  return undefined;
}

/**
 * Shape used for codec ids. Named IObject refs, IModel classes, and OpenAPI
 * generated-model $refs of the same contract share one shape. Runtime
 * construct/projection flags are not part of it; codecPublicId adds the source
 * and construction separately.
 *
 * Graph intern substitutes interned children's final codec ids. Unit tests that
 * call codecPublicId without a graph keep short-name refs.
 */
function codecShapeDescriptor(
  descriptor: ModelTypeDescriptor,
  lookup?: CodecShapeLookup,
): CodecShape {
  const named = namedShapeName(descriptor);
  if (named !== undefined) {
    if (lookup?.cycling(named)) return { kind: 'cycle', name: named };
    const interned = lookup?.codecId(named);
    return { kind: 'reference', name: interned ?? named };
  }
  if (descriptor.kind === 'object') {
    return {
      kind: 'object',
      properties: Object.fromEntries(
        Object.entries(descriptor.properties)
          .sort(([left], [right]) => compareText(left, right))
          .map(([name, property]) => [name, codecShapeDescriptor(property, lookup)]),
      ),
      required: [...descriptor.required].sort(),
      additionalProperties: typeof descriptor.additionalProperties === 'object'
        ? codecShapeDescriptor(descriptor.additionalProperties, lookup)
        : descriptor.additionalProperties,
      ...(descriptor.additionalPropertiesDeclared ? { additionalPropertiesDeclared: true } : {}),
      ...(descriptor.constraints ? { constraints: descriptor.constraints } : {}),
      ...(descriptor.validations ? { validations: descriptor.validations } : {}),
      ...(descriptor.serde ? { serde: descriptor.serde } : {}),
    };
  }
  if (descriptor.kind === 'array') {
    return { ...descriptor, item: codecShapeDescriptor(descriptor.item, lookup) };
  }
  if (descriptor.kind === 'tuple') {
    return {
      ...descriptor,
      items: descriptor.items.map((item) => codecShapeDescriptor(item, lookup)),
      ...(descriptor.rest
        ? { rest: { ...descriptor.rest, item: codecShapeDescriptor(descriptor.rest.item, lookup) } }
        : {}),
    };
  }
  if (descriptor.kind === 'union' || descriptor.kind === 'intersection') {
    const variants = descriptor.variants.map((variant) => {
      const shape = codecShapeDescriptor(variant, lookup);
      return { shape, key: canonicalDescriptorKey(shape) };
    });
    // Sort for a stable identity; an explicit tag table follows its variants.
    const order = variants.map((_, index) => index)
      .sort((left, right) => compareText(variants[left].key, variants[right].key));
    const discriminator = descriptor.kind === 'union' ? descriptor.discriminator : undefined;
    return {
      ...descriptor,
      variants: order.map((index) => variants[index].shape),
      ...(discriminator
        ? {
          discriminator: {
            ...discriminator,
            variants: order.map((index) => discriminator.variants[index]),
            ...(discriminator.defaultVariant === undefined ? {} : { defaultVariant: order.indexOf(discriminator.defaultVariant) }),
          },
        }
        : {}),
    };
  }
  return descriptor;
}

function namedCodecRefs(descriptor: ModelTypeDescriptor): readonly string[] {
  const names = new Set<string>();
  const walk = (value: ModelTypeDescriptor): void => {
    const named = namedShapeName(value);
    if (named !== undefined) {
      names.add(named);
      return;
    }
    for (const child of childDescriptors(value)) walk(child);
    const wire = serdeWireDescriptor(value.serde);
    if (wire && wire !== value) walk(wire);
  };
  walk(descriptor);
  return [...names];
}

/** Intern named descriptors children-first so parent hashes include nested codec ids. */
export function internDescriptors(
  graph: SchemaGraph,
  entries: ReadonlyArray<{
    readonly name: string;
    readonly descriptor: ModelTypeDescriptor;
    readonly emitClass?: boolean;
    readonly validation?: GolemProfile['validation'];
  }>,
): ReadonlyMap<string, string> {
  const interned = new Set<(typeof entries)[number]>();
  const nodeIds = new Map<string, string>();
  const stack = new Set<string>();
  const visit = (entry: (typeof entries)[number]): void => {
    if (interned.has(entry)) return;
    if (stack.has(entry.name)) return;
    stack.add(entry.name);
    for (const child of namedCodecRefs(entry.descriptor)) {
      for (const next of entries) {
        if (codecShortName(next.name) === child) visit(next);
      }
    }
    interned.add(entry);
    nodeIds.set(entry.name, graph.intern(entry.descriptor, entry.name, entry.emitClass === true, entry.validation).id);
    stack.delete(entry.name);
  };
  for (const entry of entries) visit(entry);
  return nodeIds;
}

/** How a codec builds values: where its model comes from and whether `parse` constructs a class. */
export interface CodecBuildIdentity {
  readonly source: 'typescript' | 'openapi';
  readonly constructs: boolean;
}

/**
 * Runtime codec id: short name plus a hash of the contract shape and, when given,
 * how the codec builds values, not the file path. A plain-object codec and a class
 * codec, or a TypeScript and an OpenAPI codec, never share an id.
 */
export function codecPublicId(
  name: string,
  descriptor: ModelTypeDescriptor,
  lookup?: CodecShapeLookup,
  identity?: CodecBuildIdentity,
): string {
  const shape = codecShapeDescriptor(descriptor, lookup);
  const key = identity === undefined
    ? canonicalDescriptorKey(shape)
    : `${identity.source}:${identity.constructs ? 'class' : 'plain'}:${canonicalDescriptorKey(shape)}`;
  return `${codecShortName(name)}_${hash8(key)}`;
}

/** `<file>#<name>` for every name the source declares that resolves to the codec: the model, by the name it is written with (`$d`, not `_d`), and each class linked to it. */
function codecDeclarationKeys(source: string, name: string, classNames: readonly string[] = []): string[] {
  const file = source.replace(/\\/g, '/');
  return [...new Set([name, ...classNames])].map((declared) => `${file}#${declared}`);
}

/** The `.golem/codec-keys.json` text of the job that provides `ModelBoundary`: every `<source>#<name>` declaration and the codec id it stands for. */
export function emitCodecDeclarationTable(
  entries: ReadonlyArray<{ readonly source: string; readonly name: string; readonly codecId: string; readonly classNames?: readonly string[] }>,
): string {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    for (const key of codecDeclarationKeys(entry.source, entry.name, entry.classNames)) {
      const previous = seen.get(key);
      if (previous !== undefined && previous !== entry.codecId) {
        throw new TypeError(`Codec declaration ${JSON.stringify(key)} maps to both ${previous} and ${entry.codecId}.`);
      }
      seen.set(key, entry.codecId);
    }
  }
  const keys = Object.fromEntries([...seen.entries()].sort(([left], [right]) => compareText(left, right)));
  return `${JSON.stringify({ version: 1, keys }, null, 2)}\n`;
}

function structural(descriptor: ModelTypeDescriptor): boolean {
  return nodeKind(descriptor) === 'object';
}

function asReference(name: string): ModelTypeDescriptor {
  return { kind: 'reference', name };
}

function isTypeDescriptor(value: unknown): value is ModelTypeDescriptor {
  return typeof value === 'object'
    && value !== null
    && typeof Reflect.get(value, 'kind') === 'string';
}

function namedReference(
  node: SchemaNode,
  original: ModelTypeDescriptor,
): ModelTypeDescriptor {
  const projection = original.kind === 'reference' ? original.projection : undefined;
  // Construct is a field-type flag (class vs type alias), not intern identity.
  // TItem and Item share a codec node; only `Item` fields should construct.
  const construct = projection
    ? undefined
    : original.kind === 'reference' && original.construct === true
      ? true as const
      : undefined;
  return {
    kind: 'reference',
    name: node.codecId,
    ...(construct ? { construct: true as const } : {}),
    ...(construct && original.kind === 'reference' && original.className !== undefined ? { className: original.className } : {}),
    ...(construct && original.kind === 'reference' && original.classFile !== undefined ? { classFile: original.classFile } : {}),
    ...(projection ? { projection: true as const } : {}),
    ...(original.validations ? { validations: original.validations } : {}),
    ...(original.constraints ? { constraints: original.constraints } : {}),
    ...(original.serde ? { serde: original.serde } : {}),
  };
}

/** A descriptor that names another type: a reference to a model, or a generated model. */
type NamedType = Extract<ModelTypeDescriptor, { readonly kind: 'reference' | 'generated-model' }>;

/**
 * The descriptor with each named type it holds replaced by `replace`. It walks the slots of a descriptor (properties, items, variants), the
 * schemas of its constraints and the wire form of its serde, and it does not enter a named type.
 */
export function mapNamedTypes(descriptor: ModelTypeDescriptor, replace: (named: NamedType) => ModelTypeDescriptor): ModelTypeDescriptor {
  if (descriptor.kind === 'reference' || descriptor.kind === 'generated-model') return replace(descriptor);
  const again = (child: ModelTypeDescriptor): ModelTypeDescriptor => mapNamedTypes(child, replace);
  let mapped: ModelTypeDescriptor;
  switch (descriptor.kind) {
    case 'object':
      mapped = {
        ...descriptor,
        properties: Object.fromEntries(Object.entries(descriptor.properties).map(([name, property]) => [name, again(property)])),
        additionalProperties: typeof descriptor.additionalProperties === 'object' ? again(descriptor.additionalProperties) : descriptor.additionalProperties,
      };
      break;
    case 'array':
      mapped = { ...descriptor, item: again(descriptor.item) };
      break;
    case 'tuple':
      mapped = { ...descriptor, items: descriptor.items.map(again), ...(descriptor.rest ? { rest: { ...descriptor.rest, item: again(descriptor.rest.item) } } : {}) };
      break;
    case 'union':
    case 'intersection':
      mapped = { ...descriptor, variants: descriptor.variants.map(again) };
      break;
    case 'any': case 'bigint': case 'boolean': case 'class-value': case 'literal': case 'never': case 'null': case 'number': case 'string':
    case 'undefined': case 'unknown':
      mapped = descriptor;
      break;
    default: return assertNever(descriptor);
  }
  const constraints = mapped.constraints?.map((constraint) => mapConstraintSchemaValues(constraint, (value) => (isTypeDescriptor(value) ? again(value) as ConstraintSchemaValue : value)));
  const wire = serdeWireDescriptor(mapped.serde);
  const serde = mapped.serde && wire ? serdeWithWire(mapped.serde, again(wire)) : mapped.serde;
  return { ...mapped, ...(constraints ? { constraints } : {}), ...(serde ? { serde } : {}) };
}

function rewriteConstraint(
  constraint: ModelConstraint,
  lookup: (descriptor: ModelTypeDescriptor) => SchemaNode | undefined,
): ModelConstraint {
  return mapConstraintSchemaValues(constraint, (value) => (
    isTypeDescriptor(value) ? rewriteToRefs(value, lookup) as ConstraintSchemaValue : value
  ));
}

function rewriteMetadata(
  descriptor: ModelTypeDescriptor,
  lookup: (descriptor: ModelTypeDescriptor) => SchemaNode | undefined,
): ModelTypeDescriptor {
  const constraints = descriptor.constraints?.map((constraint) => rewriteConstraint(constraint, lookup));
  const wire = serdeWireDescriptor(descriptor.serde);
  const serde = descriptor.serde && wire && wire !== descriptor
    ? serdeWithWire(descriptor.serde, rewriteToRefs(wire, lookup))
    : descriptor.serde;
  if (constraints === undefined && serde === descriptor.serde) return descriptor;
  return {
    ...descriptor,
    ...(constraints ? { constraints } : {}),
    ...(serde ? { serde } : {}),
  };
}

function rewriteToRefs(
  descriptor: ModelTypeDescriptor,
  lookup: (descriptor: ModelTypeDescriptor) => SchemaNode | undefined,
  nullWidened = false,
): ModelTypeDescriptor {
  const named = namedIdentity(descriptor);
  let rewritten: ModelTypeDescriptor;
  if (named) {
    const node = lookup(descriptor) ?? lookup(asReference(named));
    // A nullable object is a union node (object, null) that emits a class. Its reference keeps its two planes when the
    // field widens the reference with null; a bare reference to it keeps reading the component as the codec id.
    if (node && (node.descriptor.kind === 'object' || (descriptor.kind === 'reference' && descriptor.projection) || (nullWidened && node.descriptor.kind === 'union' && node.emitClass) || node.siblingCodec)) {
      // Keep named references for conversion/construct. Parent schemas
      // inline an opaque object when the child did not emit a codec.
      rewritten = namedReference(node, descriptor);
    } else rewritten = descriptor;
  } else {
    switch (descriptor.kind) {
      case 'object':
        rewritten = {
          ...descriptor,
          properties: Object.fromEntries(
            Object.entries(descriptor.properties).map(([name, property]) => [
              name,
              rewriteToRefs(property, lookup),
            ]),
          ),
          additionalProperties: typeof descriptor.additionalProperties === 'object'
            ? rewriteToRefs(descriptor.additionalProperties, lookup)
            : descriptor.additionalProperties,
        };
        break;
      case 'array':
        rewritten = { ...descriptor, item: rewriteToRefs(descriptor.item, lookup) };
        break;
      case 'tuple':
        rewritten = {
          ...descriptor,
          items: descriptor.items.map((item) => rewriteToRefs(item, lookup)),
          rest: descriptor.rest
            ? { ...descriptor.rest, item: rewriteToRefs(descriptor.rest.item, lookup) }
            : descriptor.rest,
        };
        break;
      case 'union':
      case 'intersection':
        rewritten = {
          ...descriptor,
          variants: descriptor.variants.map((variant) => rewriteToRefs(
            variant,
            lookup,
            descriptor.kind === 'union' && descriptor.variants.some((item) => item.kind === 'null'),
          )),
        };
        break;
      case 'any': case 'bigint': case 'boolean': case 'class-value': case 'generated-model': case 'literal': case 'never': case 'null':
      case 'number': case 'reference': case 'string': case 'undefined': case 'unknown':
        rewritten = descriptor;
        break;
      default: return assertNever(descriptor);
    }
  }
  return rewriteMetadata(rewritten, lookup);
}

export function createSchemaGraph(
  definitions: Readonly<Record<string, ModelTypeDescriptor>> = {},
  options: SchemaGraphOptions = {},
): SchemaGraph {
  const nodes = new Map<string, SchemaNode>();
  // The index of `nodeByCodecId`; every change of `nodes` goes through `setNode` or `deleteNode`, which drop it.
  let indexed: Map<string, SchemaNode> | undefined;
  const setNode = (id: string, node: SchemaNode): void => {
    nodes.set(id, node);
    indexed = undefined;
  };
  const deleteNode = (id: string): void => {
    nodes.delete(id);
    indexed = undefined;
  };
  const byKey = new Map<string, string>();
  const byName = new Map<string, string>();
  // Interned nodes by the exact name they were interned under; short names can be ambiguous, these are not.
  const byRawName = new Map<string, string>();
  const byPublicId = new Map<string, string>();
  const codecSource = options.codecSource ?? 'typescript';
  const stringGuardId = options.stringGuardId;
  const stringGuardApplyOn = options.stringGuardApplyOn;
  const stringGuardOptions = stringGuardId === undefined
    ? {}
    : { stringGuardId, ...(stringGuardApplyOn === undefined ? {} : { stringGuardApplyOn }) };
  let anonymous = 0;
  let sealed = false;

  // Short names being interned, for codec shapes; raw names being interned, for cycle detection.
  const internStack = new Set<string>();
  const internRawStack = new Set<string>();
  const internLookup = (): CodecShapeLookup => ({
    cycling: (short) => internStack.has(short),
    codecId: (short) => {
      if (internStack.has(short)) return undefined;
      const nodeId = byName.get(short) ?? byPublicId.get(short);
      const node = nodeId ? nodes.get(nodeId) : undefined;
      if (!node || (node.kind === 'reference' && !node.siblingCodec)) return undefined;
      return node.codecId;
    },
  });

  // The job keys its ids by the name the source writes (`$d`), not the short name (`_d`), which another source name can share.
  const fixedCodecId = (raw: string): string | undefined => options.codecIds?.get(raw) ?? options.fixedIds?.get(raw);

  const rememberShortName = (named: string, id: string): void => {
    const existing = byName.get(named);
    if (existing === undefined) {
      byName.set(named, id);
      return;
    }
    if (existing !== id) byName.delete(named);
  };

  const nodeFor = (descriptor: ModelTypeDescriptor, name?: string, constructs?: boolean): SchemaNode | undefined => {
    const named = name ?? namedIdentity(descriptor);
    if (named) {
      // A name the job gave an id of its own is that node: the hash of a shape is the same for `A$` and `A_`.
      const fixedHit = fixedCodecId(named);
      const fixedNode = fixedHit === undefined ? undefined : byPublicId.get(fixedHit);
      if (fixedNode !== undefined && nodes.has(fixedNode)) return nodes.get(fixedNode);
      if (descriptor.kind === 'object' || (name !== undefined && descriptor.kind !== 'reference' && descriptor.kind !== 'generated-model')) {
        const lookup = internLookup();
        const hashed = (constructs === undefined ? [true, false] : [constructs])
          .map((constructs) => byPublicId.get(codecPublicId(named, descriptor, lookup, { source: codecSource, constructs })))
          .find((id) => id !== undefined);
        if (hashed) return nodes.get(hashed);
      }
      const publicHit = byPublicId.get(named);
      if (publicHit) return nodes.get(publicHit);
      const id = byRawName.get(named) ?? byName.get(named);
      return id ? nodes.get(id) : undefined;
    }
    const id = byKey.get(canonicalDescriptorKey(descriptor));
    return id ? nodes.get(id) : undefined;
  };

  const cyclePlaceholder = (raw: string, named: string, descriptor: ModelTypeDescriptor): SchemaNode => {
    const rawId = byRawName.get(raw);
    const rawExisting = rawId ? nodes.get(rawId) : undefined;
    if (rawExisting) return rawExisting;
    const shortId = byName.get(named);
    const shortExisting = shortId ? nodes.get(shortId) : undefined;
    if (shortExisting) return shortExisting;
    const id = identifierFromName(nodes.has(identifierFromName(named)) ? raw : named);
    const placeholder: SchemaNode = {
      id,
      name: named,
      codecId: named,
      descriptor,
      jsonSchema: true,
      modelJsonSchema: true,
      sameSchema: true,
      edges: [],
      emitClass: false,
      kind: nodeKind(descriptor),
    };
    setNode(id, placeholder);
    rememberShortName(named, id);
    byRawName.set(raw, id);
    return placeholder;
  };

  const intern = (
    descriptor: ModelTypeDescriptor,
    name?: string,
    emitClass = false,
    validation?: GolemProfile['validation'],
  ): SchemaNode => {
    if (sealed) throw new TypeError('Schema graph is sealed.');
    const applyFlags = (existing: SchemaNode): SchemaNode => {
      const nextEmit = emitClass || existing.emitClass;
      // The first level a node is given stays: a node is interned from one model, whose level the project caps.
      const nextValidation = existing.validation ?? validation;
      if (nextEmit === existing.emitClass && nextValidation === existing.validation) return existing;
      const next: SchemaNode = {
        ...existing,
        emitClass: nextEmit,
        ...(nextValidation === undefined ? {} : { validation: nextValidation }),
      };
      setNode(existing.id, next);
      return next;
    };
    if (descriptor.kind === 'generated-model' || descriptor.kind === 'reference') {
      const raw = name ?? namedIdentity(descriptor) ?? 'Generated';
      const named = codecShortName(raw);
      const interned = byRawName.get(raw);
      const rawHit = interned === undefined ? undefined : nodes.get(interned);
      if (rawHit) return applyFlags(rawHit);
      // A reference to a model this graph is interning (a recursive model) is that model, not a sibling's.
      const siblingId = descriptor.kind === 'reference' && !internRawStack.has(raw) ? options.codecIds?.get(raw) : undefined;
      const exactId = fixedCodecId(raw);
      const foundByShortName = nodeFor(descriptor, named) ?? nodeFor(asReference(named), named);
      // The job fixes the id of a sibling by the name the source writes: a node of another id is another model that shares the short name.
      const found = foundByShortName && (exactId === undefined || foundByShortName.codecId === exactId) ? foundByShortName : undefined;
      if (found) return applyFlags(found);
      // A reference to an ambiguous short name must not take the id of a node interned under it.
      const taken = nodes.get(identifierFromName(named));
      const id = taken && (taken.kind !== 'reference' || foundByShortName !== undefined) ? identifierFromName(`${raw}__reference`) : identifierFromName(named);
      const placeholder: SchemaNode = {
        id,
        name: named,
        codecId: siblingId ?? named,
        descriptor,
        jsonSchema: { type: 'object' },
        modelJsonSchema: { type: 'object' },
        sameSchema: true,
        edges: [],
        emitClass: false,
        kind: 'reference',
        ...(validation === undefined ? {} : { validation }),
        ...(siblingId === undefined ? {} : { siblingCodec: true as const }),
      };
      if (siblingId !== undefined) byPublicId.set(siblingId, id);
      setNode(id, placeholder);
      rememberShortName(named, id);
      if (raw !== named) rememberShortName(raw, id);
      byRawName.set(raw, id);
      return placeholder;
    }
    const raw = name ?? namedIdentity(descriptor);
    const named = raw ? codecShortName(raw) : undefined;
    if (raw && named && internRawStack.has(raw)) return cyclePlaceholder(raw, named, descriptor);
    if (namedIdentity(descriptor) && !name) {
      const existing = nodeFor(descriptor);
      if (existing) return applyFlags(existing);
    }
    if (!named && !structural(descriptor)) {
      const id = `__scalar_${(anonymous += 1).toString(36)}`;
      return {
        id,
        name: id,
        codecId: id,
        descriptor,
        jsonSchema: true,
        modelJsonSchema: true,
        sameSchema: true,
        edges: [],
        emitClass: false,
        kind: 'scalar',
      };
    }
    // An unnamed type validates when any validating model holds it, so an off holder interned first does not switch it off.
    const level = !named && validation === false && options.validatedShapes?.has(canonicalDescriptorKey(descriptor)) === true ? true : validation;
    if (!named) {
      const existingId = byKey.get(canonicalDescriptorKey(descriptor));
      if (existingId) {
        const existing = nodes.get(existingId);
        if (existing) return existing;
      }
    }
    const stackKey = named ?? `__anon_stack_${(anonymous += 1).toString(36)}`;
    const shortOnStack = internStack.has(stackKey);
    internStack.add(stackKey);
    if (raw) internRawStack.add(raw);
    const nestedEdges: string[] = [];
    forEachHeldType(descriptor, (child) => {
      const childNode = namedIdentity(child) ? intern(child) : intern(child, undefined, false, level);
      if (!childNode.id.startsWith('__scalar_')) nestedEdges.push(childNode.id);
    });
    // An unnamed object type is identified by its shape, so its id is stable across unrelated edits
    // and two files' anonymous types never share an id unless they are the same codec.
    const computedId = codecPublicId(named ?? 'Anonymous', descriptor, internLookup(), { source: codecSource, constructs: emitClass });
    const publicId = raw && named ? fixedCodecId(raw) ?? computedId : computedId;
    if (!shortOnStack) internStack.delete(stackKey);
    if (raw) internRawStack.delete(raw);
    // A placeholder made for this exact raw name stands in for the node; another raw name's is a different schema.
    const rawPlaceholderId = raw ? byRawName.get(raw) : undefined;
    const rawPlaceholder = rawPlaceholderId ? nodes.get(rawPlaceholderId) : undefined;
    const shortHitId = named ? byName.get(named) : undefined;
    const shortHit = shortHitId ? nodes.get(shortHitId) : undefined;
    const shortExisting = rawPlaceholder ?? shortHit;
    if (named && publicId) {
      const hashedId = byPublicId.get(publicId);
      if (hashedId) {
        const existing = nodes.get(hashedId);
        if (existing) return applyFlags(existing);
      }
      const cycleHit = shortExisting && shortExisting.codecId === named && shortExisting.kind !== 'reference';
      // The same short name with a different shape keeps both nodes.
      if (!cycleHit && shortExisting && shortExisting.kind !== 'reference' && shortExisting.codecId === publicId) {
        return applyFlags(shortExisting);
      }
    }
    const preferredId = identifierFromName(named ?? computedId);
    const taken = nodes.get(preferredId);
    const cycleHit = Boolean(named && shortExisting && shortExisting.codecId === named && shortExisting.kind !== 'reference');
    const id = cycleHit && shortExisting
      ? shortExisting.id
      : shortExisting?.kind === 'reference'
        ? shortExisting.id
        : taken && publicId && taken.codecId !== publicId
          ? identifierFromName(publicId)
          : preferredId;
    const placeholder: SchemaNode = {
      id,
      name: named ?? id,
      codecId: publicId ?? id,
      descriptor,
      jsonSchema: true,
      modelJsonSchema: true,
      sameSchema: true,
      edges: [...new Set(nestedEdges)].filter((edge) => edge !== id),
      emitClass,
      kind: nodeKind(descriptor),
      ...(level === undefined ? {} : { validation: level }),
      ...(named ? {} : { anonymous: true as const }),
    };
    if (shortExisting?.kind === 'reference' && shortExisting.id !== id) {
      deleteNode(shortExisting.id);
    }
    setNode(id, placeholder);
    if (!byKey.has(canonicalDescriptorKey(descriptor))) {
      byKey.set(canonicalDescriptorKey(descriptor), id);
    }
    if (publicId) byPublicId.set(publicId, id);
    // A job-fixed id replaces the local hash; lookups by that hash still find the node.
    if (computedId && computedId !== publicId && !byPublicId.has(computedId)) byPublicId.set(computedId, id);
    if (named) rememberShortName(named, id);
    if (raw && raw !== named) rememberShortName(raw, id);
    if (raw) byRawName.set(raw, id);
    return placeholder;
  };

  const seal = (): void => {
    const rewrittenNodes = new Map<string, ModelTypeDescriptor>();
    for (const [id, node] of nodes) {
      rewrittenNodes.set(id, rewriteToRefs(node.descriptor, (descriptor) => nodeFor(descriptor)));
    }
    // A sibling codec's schema is registered by its own module; reference it by id.
    const definitionsMap = Object.fromEntries(
      [...nodes.values()].map((node) => [node.codecId, node.siblingCodec
        ? { kind: 'generated-model', id: node.codecId } as ModelTypeDescriptor
        : rewrittenNodes.get(node.id) ?? node.descriptor]),
    );
    const opaqueReferenceIds = new Set(
      [...nodes.values()]
        .filter((node) => node.validation === false)
        .flatMap((node) => [node.codecId, node.name, node.id]),
    );
    for (const [id, node] of nodes) {
      const rewritten = rewrittenNodes.get(id) ?? node.descriptor;
      const options = {
        definitions: definitionsMap,
        executableBindings: node.validation !== false,
        opaqueReferenceIds,
        ...(node.validation === false ? {} : stringGuardOptions),
      } as const;
      const jsonSchema = schemaForDescriptor(rewritten, { ...options, representation: 'wire' });
      const modelJsonSchema = schemaForDescriptor(rewritten, { ...options, representation: 'model' });
      setNode(id, {
        ...node,
        descriptor: rewritten,
        jsonSchema,
        modelJsonSchema,
        sameSchema: canonicalSchemaKey(jsonSchema) === canonicalSchemaKey(modelJsonSchema),
      });
    }
    // A reference to another module's codec reads the same in both planes, so the comparison above
    // cannot see that codec's wire form: a node that reaches a codec with a `#wire` schema has its own.
    const externalWireIds = options.externalWireIds;
    if (externalWireIds !== undefined && externalWireIds.size > 0) {
      const publishesWire = (node: SchemaNode): boolean => [
        node.codecId, node.name, node.id, ...(node.descriptor.kind === 'generated-model' ? [node.descriptor.id] : []),
      ].some((alias) => externalWireIds.has(alias));
      // A descriptor that holds an SDK schema inline checks it through the SDK's validator, so it reads that schema's wire form too.
      const holdsPublishedWire = (value: unknown): boolean => {
        if (Array.isArray(value)) return value.some(holdsPublishedWire);
        if (value === null || typeof value !== 'object') return false;
        const held = (value as { readonly sdkNode?: unknown }).sdkNode;
        return (typeof held === 'string' && externalWireIds.has(held)) || Object.values(value).some(holdsPublishedWire);
      };
      const reachesWire = (node: SchemaNode, seen: Set<string>): boolean => {
        if (node.validation === false || seen.has(node.id)) return false;
        seen.add(node.id);
        if (node.kind === 'reference' && publishesWire(node)) return true;
        if (holdsPublishedWire(node.descriptor)) return true;
        return node.edges.some((edge) => {
          const target = nodes.get(edge);
          return target !== undefined && reachesWire(target, seen);
        });
      };
      for (const [id, node] of nodes) {
        if (node.sameSchema && !node.siblingCodec && node.kind !== 'reference' && reachesWire(node, new Set())) {
          setNode(id, { ...node, sameSchema: false });
        }
      }
    }
    // Residual schemas: iterate to a fixed point so a reference (recursive ones
    // included) points at a residual schema only when that model has one.
    const residualIds = {
      modelOnly: new Set<string>(options.externalResidualIds?.modelOnly ?? []),
      wireOnly: new Set<string>(options.externalResidualIds?.wireOnly ?? []),
    };
    // External codecs (another module or an SDK) publish their own residual schemas.
    // Under ingress-only `stringGuard`, a model whose fields are all scalar string `TSerde`s has identical
    // wire and model JSON schemas (`sameSchema === true`), yet still needs `#model-only` post-decode guarding.
    const residualCandidates = [...nodes.entries()].filter(([, node]) =>
      (!node.sameSchema || stringGuardId !== undefined) && node.validation !== false && !node.siblingCodec
      && node.kind !== 'reference' && node.descriptor.kind !== 'generated-model' && node.descriptor.kind !== 'reference');
    const derive = (id: string, node: SchemaNode, plane: 'model-only' | 'wire-only'): JsonSchema =>
      schemaForDescriptor(rewrittenNodes.get(id) ?? node.descriptor, {
        definitions: definitionsMap,
        executableBindings: true,
        opaqueReferenceIds,
        ...stringGuardOptions,
        representation: plane,
        residualReferences: residualIds,
        referencePrefix: GENERATED_MODEL_SCHEMA_REF_PREFIX,
      });
    for (let changed = true; changed;) {
      changed = false;
      for (const [id, node] of residualCandidates) {
        const checkWireOnly = !node.sameSchema || stringGuardApplyOn === 'both';
        const planes: readonly ('model-only' | 'wire-only')[] = checkWireOnly ? ['model-only', 'wire-only'] : ['model-only'];
        for (const plane of planes) {
          const found = plane === 'model-only' ? residualIds.modelOnly : residualIds.wireOnly;
          if (found.has(node.codecId) || derive(id, node, plane) === true) continue;
          for (const alias of [node.codecId, node.name, node.id]) found.add(alias);
          changed = true;
        }
      }
    }
    for (const [id, node] of residualCandidates) {
      const modelOnly = derive(id, node, 'model-only');
      const wireOnly = !node.sameSchema || stringGuardApplyOn === 'both' ? derive(id, node, 'wire-only') : true;
      const hasResidual = modelOnly !== true || wireOnly !== true;
      setNode(id, {
        ...node,
        ...(hasResidual ? { sameSchema: false } : {}),
        ...(modelOnly === true ? {} : { modelOnlyJsonSchema: modelOnly }),
        ...(wireOnly === true ? {} : { wireOnlyJsonSchema: wireOnly }),
      });
    }
    sealed = true;
  };

  internDescriptors(
    { intern } as SchemaGraph,
    Object.entries(definitions).map(([name, descriptor]) => ({ name, descriptor })),
  );

  const nodeByCodecId = (codecId: string): SchemaNode | undefined => {
    if (indexed === undefined) {
      indexed = new Map<string, SchemaNode>();
      for (const node of nodes.values()) if (node.kind !== 'reference' && !indexed.has(node.codecId)) indexed.set(node.codecId, node);
    }
    return indexed.get(codecId);
  };

  return {
    nodes,
    ...(stringGuardId === undefined ? {} : { stringGuardId }),
    ...(stringGuardApplyOn === undefined ? {} : { stringGuardApplyOn }),
    intern,
    nodeFor,
    nodeByCodecId,
    seal,
    topo() {
      const visiting = new Set<string>();
      const ordered: SchemaNode[] = [];
      const seen = new Set<string>();
      const visit = (id: string): void => {
        if (seen.has(id) || id.startsWith('__scalar_')) return;
        if (visiting.has(id)) return;
        visiting.add(id);
        const node = nodes.get(id);
        if (!node) return;
        for (const edge of node.edges) visit(edge);
        visiting.delete(id);
        seen.add(id);
        ordered.push(node);
      };
      for (const id of nodes.keys()) visit(id);
      return ordered;
    },
  };
}
