import { assertNever } from '../../assert-never.js';
import { jsonEqual } from '../../json-equal.js';
import type { ModelConstraint, ModelTypeDescriptor } from '../../model-registry.js';
import { GENERATED_MODEL_SCHEMA_REF_PREFIX, MODEL_INSTANCE_KEYWORD } from '../../schema-keywords.js';
import { isKnownFormat } from '../../validation-formats.js';
import { GolemDiagnosticSeverity, compareText, isRecord, type GolemDiagnostic, type GolemProfile } from '../generator-core.js';
import { isRuntimeFunction } from '../rt.js';
import {
  generatedModelShortName,
  isBrandDescriptor,
  serdeWireDescriptor,
  validationBindingId,
} from '../schema.js';
import { codecShortName, type SchemaGraph, type SchemaNode } from '../schema-graph.js';
import { lower } from './lower.js';
import type { CompileInput, CompileOptions } from './options.js';
import {
  ALWAYS,
  type IrAdditional,
  type IrCheck,
  type IrFunction,
  type IrModule,
  type IrSchema,
  type IrValidationImport,
} from './ir.js';

const VALIDATE_UNSUPPORTED_KEYWORD = 'VALIDATE_UNSUPPORTED_KEYWORD';
const VALIDATE_INVALID_PATTERN = 'VALIDATE_INVALID_PATTERN';
const VALIDATE_UNKNOWN_FORMAT = 'VALIDATE_UNKNOWN_FORMAT';
const VALIDATE_REF_CYCLE = 'VALIDATE_REF_CYCLE';
const VALIDATE_UNKNOWN_VALIDATION = 'VALIDATE_UNKNOWN_VALIDATION';

const NEVER: IrSchema = { kind: 'never' };

export interface DescriptorCompileInput {
  readonly graphs: readonly SchemaGraph[];
  readonly defaultValidation: GolemProfile['validation'];
  /** Extra raw JSON Schema roots (e.g. tag schemas `golem:model-tag:*`, external closure codecs, OpenAPI SDK operation roots). */
  readonly extraRoots?: ReadonlyMap<string, unknown>;
  readonly extraResources?: ReadonlyMap<string, unknown>;
  readonly validations?: CompileInput['validations'];
}

interface LoweringResult {
  readonly module: IrModule;
  readonly diagnostics: readonly GolemDiagnostic[];
}

interface GraphNodeEntry {
  readonly graph: SchemaGraph;
  readonly node: SchemaNode;
}

type MutableFunction = { -readonly [Key in keyof IrFunction]: IrFunction[Key] };

/**
 * The codecs compiled from `graphs`: every validating node and every reachable non-off node.
 * Matches `validation-plan.ts`'s `compiledCodecIds` rule exactly.
 */
export function compiledGraphCodecIds(
  graphs: readonly SchemaGraph[],
  defaultValidation: GolemProfile['validation'],
): ReadonlySet<string> {
  const entries = graphs
    .flatMap(graph => [...graph.nodes.values()].map(node => ({ graph, node })))
    .sort((left, right) => compareText(left.node.codecId, right.node.codecId) || compareText(left.node.id, right.node.id));
  const own = new Map<string, GraphNodeEntry>();
  for (const entry of entries) {
    if (entry.node.kind !== 'reference') own.set(entry.node.codecId, entry);
  }
  const compiled = new Set<string>();
  const pending = defaultValidation === false ? [] : [...own.values()].filter(({ node }) => node.validation !== false);
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if (compiled.has(entry.node.codecId)) continue;
    compiled.add(entry.node.codecId);
    for (const edge of entry.node.edges) {
      const reached = entry.graph.nodes.get(edge);
      if (reached === undefined) continue;
      const target = reached.kind === 'reference' ? own.get(reached.codecId) : { node: reached, graph: entry.graph };
      if (target !== undefined && target.node.validation !== false) pending.push(target);
    }
  }
  return compiled;
}

function holdsNonFiniteNumber(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(holdsNonFiniteNumber);
  return isRecord(value) && Object.values(value).some(holdsNonFiniteNumber);
}

function patternError(source: string): string | undefined {
  try {
    new RegExp(source, 'u');
    return undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return error.message;
    throw error;
  }
}

function allDistinct(values: readonly unknown[]): boolean {
  return values.every((value, position) => values.findIndex(other => jsonEqual(value, other)) === position);
}

function unwrapSdkNode(descriptor: ModelTypeDescriptor): ModelTypeDescriptor {
  const sdkNode = (descriptor as { readonly sdkNode?: unknown }).sdkNode;
  if (typeof sdkNode !== 'string') return descriptor;
  return {
    kind: 'generated-model',
    id: sdkNode,
    ...(descriptor.validations === undefined ? {} : { validations: descriptor.validations }),
    ...(descriptor.constraints === undefined ? {} : { constraints: descriptor.constraints }),
    ...(descriptor.serde === undefined ? {} : { serde: descriptor.serde }),
  };
}

function modelClassId(variant: ModelTypeDescriptor): string | undefined {
  const unwrapped = unwrapSdkNode(variant);
  if (unwrapped.kind === 'reference') return unwrapped.name;
  if (unwrapped.kind === 'generated-model') return generatedModelShortName(unwrapped.id);
  return undefined;
}

function isSimpleConstraint(constraint: ModelConstraint): boolean {
  switch (constraint.kind) {
    case 'integer':
    case 'minimum':
    case 'maximum':
    case 'exclusiveMinimum':
    case 'exclusiveMaximum':
    case 'multipleOf':
    case 'minLength':
    case 'maxLength':
    case 'pattern':
    case 'format':
    case 'minItems':
    case 'maxItems':
    case 'uniqueItems':
    case 'minProperties':
    case 'maxProperties':
    case 'dependentRequired':
    case 'enum':
      return true;
    case 'contains':
    case 'minContains':
    case 'maxContains':
    case 'propertyNames':
    case 'additionalProperties':
    case 'unevaluatedProperties':
    case 'items':
    case 'unevaluatedItems':
    case 'not':
    case 'patternProperties':
    case 'dependentSchemas':
    case 'oneOf':
    case 'allOf':
    case 'ifThenElse':
      return false;
    default:
      return assertNever(constraint);
  }
}

/** True when all constraints can be lowered directly without conflicting duplicate keywords. */
function constraintsAreDirect(constraints: readonly ModelConstraint[] | undefined): boolean {
  if (!constraints || constraints.length === 0) return true;
  const seen = new Map<string, string>();
  for (const constraint of constraints) {
    if (!isSimpleConstraint(constraint)) return false;
    const key = constraint.kind;
    if (key === 'dependentRequired') continue;
    const serialized = JSON.stringify(constraint);
    const prev = seen.get(key);
    if (prev !== undefined && prev !== serialized) return false;
    seen.set(key, serialized);
  }
  return true;
}

/**
 * True when `descriptor` (on `plane`) can be lowered directly to `IrSchema` without falling back
 * to JSON Schema serialization + `lower.ts`.
 */
function canLowerDirectly(
  raw: ModelTypeDescriptor,
  plane: 'model' | 'wire',
  seen: Set<ModelTypeDescriptor> = new Set(),
): boolean {
  const descriptor = unwrapSdkNode(raw);
  if (seen.has(descriptor)) return false;
  seen.add(descriptor);
  try {
    if (plane === 'wire' && descriptor.serde !== undefined) {
      const wire = serdeWireDescriptor(descriptor.serde);
      if (wire !== undefined) return canLowerDirectly(wire, 'wire', seen);
    }
    if (!constraintsAreDirect(descriptor.constraints)) return false;
    switch (descriptor.kind) {
      case 'any':
      case 'unknown':
      case 'never':
      case 'null':
      case 'boolean':
      case 'string':
      case 'number':
      case 'bigint':
      case 'undefined':
      case 'literal':
      case 'class-value':
      case 'reference':
      case 'generated-model':
        return true;
      case 'array':
        return canLowerDirectly(descriptor.item, plane, seen);
      case 'tuple':
        if (descriptor.rest !== undefined && descriptor.rest.index !== descriptor.items.length) return false;
        return descriptor.items.every(item => canLowerDirectly(item, plane, seen))
          && (descriptor.rest === undefined || canLowerDirectly(descriptor.rest.item, plane, seen));
      case 'object':
        return Object.values(descriptor.properties).every(prop => canLowerDirectly(prop, plane, seen))
          && (typeof descriptor.additionalProperties !== 'object'
            || canLowerDirectly(descriptor.additionalProperties, plane, seen));
      case 'union': {
        const present = descriptor.variants.filter(v => v.kind !== 'undefined');
        if (descriptor.discriminator !== undefined) {
          if (descriptor.discriminator.defaultVariant !== undefined) return false;
          // Model plane with class variants emits golemModelInstance + anyOf + not; delegate to lower().
          if (plane === 'model' && present.some(v => modelClassId(v) !== undefined)) return false;
          const allStringTags = descriptor.variants.every((v, index) => {
            if (v.kind === 'undefined') return true;
            const values = descriptor.discriminator?.variants[index]?.values ?? [];
            return values.length > 0 && values.every(item => typeof item === 'string' && item !== '');
          });
          if (!allStringTags) return false;
        }
        return present.every(v => canLowerDirectly(v, plane, seen));
      }
      case 'intersection':
        return descriptor.variants.every(v => canLowerDirectly(v, plane, seen));
      default:
        return assertNever(descriptor);
    }
  } finally {
    seen.delete(descriptor);
  }
}

function schemaNodeAliases(node: SchemaNode): readonly string[] {
  return [...new Set([node.codecId, node.id, node.name, codecShortName(node.name)])];
}

function addAlias(target: Map<string, Set<string>>, alias: string, codecId: string): void {
  let set = target.get(alias);
  if (set === undefined) {
    set = new Set();
    target.set(alias, set);
  }
  set.add(codecId);
}

/** Collect all `$ref` strings inside a raw JSON Schema tree. */
function collectRawRefs(value: unknown, refs: Set<string>, seen: Set<object> = new Set()): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectRawRefs(item, refs, seen);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$ref === 'string') refs.add(record.$ref);
  for (const child of Object.values(record)) collectRawRefs(child, refs, seen);
}

/** True when a raw JSON Schema tree contains `unevaluatedProperties`, `unevaluatedItems`, or `discriminator`. */
function hasContextualKeywords(value: unknown, seen: Set<object> = new Set()): boolean {
  if (typeof value !== 'object' || value === null || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some(item => hasContextualKeywords(item, seen));
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, 'unevaluatedProperties') || Object.hasOwn(record, 'unevaluatedItems') || Object.hasOwn(record, 'discriminator')) {
    return true;
  }
  return Object.values(record).some(child => hasContextualKeywords(child, seen));
}

function remapSchema(
  schema: IrSchema,
  mapFn: (id: number) => number,
  mapImport: (index: number) => number,
): IrSchema {
  if (schema.kind !== 'checks') return schema;
  return {
    kind: 'checks',
    checks: schema.checks.map(check => remapCheck(check, mapFn, mapImport)),
  };
}

function remapCheck(
  check: IrCheck,
  mapFn: (id: number) => number,
  mapImport: (index: number) => number,
): IrCheck {
  switch (check.kind) {
    case 'type':
    case 'literal':
    case 'format':
    case 'string':
    case 'number':
    case 'instance':
      return check;
    case 'class':
      return check.from === undefined ? check : { ...check, from: mapImport(check.from) };
    case 'call':
      return { kind: 'call', fn: mapFn(check.fn) };
    case 'allOf':
      return { kind: 'allOf', branches: check.branches.map(b => remapSchema(b, mapFn, mapImport)) };
    case 'union':
      return { ...check, branches: check.branches.map(mapFn) };
    case 'not':
      return { kind: 'not', fn: mapFn(check.fn) };
    case 'conditional':
      return {
        ...check,
        if: mapFn(check.if),
        ...(check.then === undefined ? {} : { then: mapFn(check.then) }),
        ...(check.else === undefined ? {} : { else: mapFn(check.else) }),
      };
    case 'dependentSchemas':
      return {
        kind: 'dependentSchemas',
        entries: check.entries.map(entry => ({ trigger: entry.trigger, fn: mapFn(entry.fn) })),
      };
    case 'array':
      return {
        ...check,
        prefixItems: check.prefixItems.map(item => remapSchema(item, mapFn, mapImport)),
        ...(check.items === undefined ? {} : { items: remapSchema(check.items, mapFn, mapImport) }),
        ...(check.contains === undefined ? {} : { contains: { ...check.contains, fn: mapFn(check.contains.fn) } }),
      };
    case 'object':
      return {
        ...check,
        properties: check.properties.map(p => ({ key: p.key, schema: remapSchema(p.schema, mapFn, mapImport) })),
        patternProperties: check.patternProperties.map(p => ({ pattern: p.pattern, schema: remapSchema(p.schema, mapFn, mapImport) })),
        ...(check.additional === undefined
          ? {}
          : {
            additional: check.additional.kind === 'forbid'
              ? check.additional
              : { kind: 'schema', schema: remapSchema(check.additional.schema, mapFn, mapImport) },
          }),
        ...(check.propertyNames === undefined ? {} : { propertyNames: mapFn(check.propertyNames) }),
      };
    case 'unevaluatedProperties':
      return { kind: 'unevaluatedProperties', schema: remapSchema(check.schema, mapFn, mapImport) };
    case 'unevaluatedItems':
      return { kind: 'unevaluatedItems', schema: remapSchema(check.schema, mapFn, mapImport) };
    case 'validation':
      return {
        kind: 'validation',
        ...(check.fn === undefined ? {} : { fn: mapFn(check.fn) }),
        calls: check.calls.map(mapImport),
      };
    default:
      return assertNever(check);
  }
}

/**
 * Lowers TypeScript `SchemaGraph` descriptors directly to `IrModule`, bypassing JSON Schema
 * serialization and `lower.ts` for standard model/wire nodes while delegating complex JSON Schema
 * constructs, residual planes, and extra roots to `lower.ts`.
 */
export function lowerDescriptors(
  input: DescriptorCompileInput,
  options: Pick<CompileOptions, 'unknownFormats' | 'documentName' | 'locate'>,
): LoweringResult {
  const entries = input.graphs
    .flatMap(graph => [...graph.nodes.values()].map(node => ({ graph, node })))
    .sort((left, right) => compareText(left.node.codecId, right.node.codecId) || compareText(left.node.id, right.node.id));
  const compiledIds = compiledGraphCodecIds(input.graphs, input.defaultValidation);

  const compiledNodes = new Map<string, GraphNodeEntry>();
  const globalAliases = new Map<string, Set<string>>();
  const localAliases = new Map<SchemaGraph, Map<string, Set<string>>>();
  const opaqueReferenceIds = new Set<string>();

  for (const graph of input.graphs) {
    const graphAliases = new Map<string, Set<string>>();
    localAliases.set(graph, graphAliases);
    for (const node of graph.nodes.values()) {
      if (node.validation === false) {
        opaqueReferenceIds.add(node.codecId);
        opaqueReferenceIds.add(node.name);
        opaqueReferenceIds.add(node.id);
      }
      if (node.kind === 'reference') continue;
      for (const alias of schemaNodeAliases(node)) {
        addAlias(graphAliases, alias, node.codecId);
        addAlias(globalAliases, alias, node.codecId);
      }
    }
  }
  for (const entry of entries) {
    if (entry.node.kind === 'reference' || !compiledIds.has(entry.node.codecId)) continue;
    if (!compiledNodes.has(entry.node.codecId)) compiledNodes.set(entry.node.codecId, entry);
  }

  const codecIdOf = (name: string, graph: SchemaGraph | undefined, place: string): string | undefined => {
    if (compiledNodes.has(name)) return name;
    const preferred = graph === undefined ? undefined : localAliases.get(graph);
    const candidates = preferred?.get(name)
      ?? preferred?.get(codecShortName(name))
      ?? globalAliases.get(name)
      ?? globalAliases.get(codecShortName(name));
    if (candidates && candidates.size > 1) {
      throw new TypeError(
        `Cannot compile validators: ${place} ${JSON.stringify(name)} `
        + `is ambiguous between codec identities ${[...candidates].sort().map(id => JSON.stringify(id)).join(', ')}. `
        + 'Regenerate the referenced model manifest with an unambiguous codec identity.',
      );
    }
    return candidates?.values().next().value;
  };

  // Partition compiled roots into direct-lowered vs JSON-Schema fallback.
  const directRoots = new Map<string, { readonly entry: GraphNodeEntry; readonly plane: 'model' | 'wire' }>();
  const fallbackRawRoots = new Map<string, { readonly schema: unknown; readonly graph?: SchemaGraph; readonly wire: boolean }>();

  for (const [codecId, entry] of compiledNodes) {
    const { node, graph } = entry;
    if (canLowerDirectly(node.descriptor, 'model')) {
      directRoots.set(codecId, { entry, plane: 'model' });
    } else {
      fallbackRawRoots.set(codecId, { schema: node.modelJsonSchema ?? node.jsonSchema, graph, wire: false });
    }
    if (!node.sameSchema) {
      const wireId = `${codecId}#wire`;
      if (canLowerDirectly(node.descriptor, 'wire')) {
        directRoots.set(wireId, { entry, plane: 'wire' });
      } else {
        fallbackRawRoots.set(wireId, { schema: node.jsonSchema, graph, wire: true });
      }
    }
    if (node.modelOnlyJsonSchema !== undefined) {
      fallbackRawRoots.set(`${codecId}#model-only`, { schema: node.modelOnlyJsonSchema, graph, wire: false });
    }
    if (node.wireOnlyJsonSchema !== undefined) {
      fallbackRawRoots.set(`${codecId}#wire-only`, { schema: node.wireOnlyJsonSchema, graph, wire: true });
    }
  }
  for (const [id, schema] of input.extraRoots ?? []) {
    fallbackRawRoots.set(id, { schema, wire: id.endsWith('#wire') || id.endsWith('#wire-only') });
  }

  // Rewrite `golem:model:*` refs and `golemModelInstance` names inside fallback roots so `lower()` resolves them.
  const allRootIds = new Set<string>([...directRoots.keys(), ...fallbackRawRoots.keys()]);
  const rewriteFallbackSchema = (value: unknown, graph: SchemaGraph | undefined, wire: boolean): unknown => {
    const active = new WeakSet<object>();
    const visit = (current: unknown): unknown => {
      if (!Array.isArray(current) && !isRecord(current)) return current;
      if (active.has(current)) return current;
      active.add(current);
      try {
        if (Array.isArray(current)) return current.map(visit);
        const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const [key, item] of Object.entries(current)) {
          if (key === '$ref' && typeof item === 'string' && item.startsWith(GENERATED_MODEL_SCHEMA_REF_PREFIX)) {
            const reference = item.slice(GENERATED_MODEL_SCHEMA_REF_PREFIX.length);
            const hash = reference.indexOf('#');
            const name = hash < 0 ? reference : reference.slice(0, hash);
            const residualPlane = hash < 0 ? undefined : reference.slice(hash);
            const resolved = codecIdOf(name, graph, 'generated model schema reference');
            if (resolved === undefined || !allRootIds.has(resolved)) {
              throw new TypeError(`Cannot compile validators: generated model schema reference ${JSON.stringify(name)} is unresolved.`);
            }
            if (residualPlane !== undefined) {
              const target = `${resolved}${residualPlane}`;
              if (!allRootIds.has(target)) {
                throw new TypeError(
                  `Cannot compile validators: residual schema ${JSON.stringify(target)} is unresolved. `
                  + 'Regenerate the referenced model manifest so it publishes residual schemas.',
                );
              }
              result[key] = target;
              continue;
            }
            result[key] = wire && allRootIds.has(`${resolved}#wire`) ? `${resolved}#wire` : resolved;
            continue;
          }
          if (key === MODEL_INSTANCE_KEYWORD && isRecord(item)) {
            const { of, among } = item;
            const idOf = (name: unknown): unknown => (typeof name === 'string' ? codecIdOf(name, graph, `the ${MODEL_INSTANCE_KEYWORD} model name`) ?? name : name);
            result[key] = {
              ...item,
              ...(of === undefined ? {} : { of: idOf(of) }),
              ...(Array.isArray(among) ? { among: among.map(idOf) } : {}),
            };
            continue;
          }
          result[key] = visit(item);
        }
        return result;
      } finally {
        active.delete(current);
      }
    };
    return visit(value);
  };

  const fallbackRoots = new Map<string, unknown>();
  for (const [id, { schema, graph, wire }] of fallbackRawRoots) {
    const rewritten = rewriteFallbackSchema(schema, graph, wire);
    fallbackRoots.set(id, isRecord(rewritten) && rewritten.$id === id
      ? Object.fromEntries(Object.entries(rewritten).filter(([k]) => k !== '$id'))
      : rewritten);
  }

  // If any fallback root has contextual keywords (`unevaluated*` or `discriminator`) and `$ref`s a direct root,
  // promote that direct root into `fallbackRoots` so `lower()` sees its full schema/evaluation.
  const fallbackRefs = new Set<string>();
  let fallbackHasContextual = false;
  for (const schema of fallbackRoots.values()) {
    collectRawRefs(schema, fallbackRefs);
    if (!fallbackHasContextual && hasContextualKeywords(schema)) fallbackHasContextual = true;
  }
  if (fallbackHasContextual) {
    const queue = [...fallbackRefs];
    for (let i = 0; i < queue.length; i++) {
      const ref = queue[i];
      const direct = directRoots.get(ref);
      if (!direct) continue;
      directRoots.delete(ref);
      const raw = direct.plane === 'wire' ? direct.entry.node.jsonSchema : (direct.entry.node.modelJsonSchema ?? direct.entry.node.jsonSchema);
      const rewritten = rewriteFallbackSchema(raw, direct.entry.graph, direct.plane === 'wire');
      const cleaned = isRecord(rewritten) && rewritten.$id === ref
        ? Object.fromEntries(Object.entries(rewritten).filter(([k]) => k !== '$id'))
        : rewritten;
      fallbackRoots.set(ref, cleaned);
      const nestedRefs = new Set<string>();
      collectRawRefs(cleaned, nestedRefs);
      for (const nextRef of nestedRefs) {
        if (!fallbackRefs.has(nextRef)) {
          fallbackRefs.add(nextRef);
          queue.push(nextRef);
        }
      }
    }
  }

  // State for the combined IrModule.
  const functions: MutableFunction[] = [];
  const validationImports: IrValidationImport[] = [];
  const diagnostics: GolemDiagnostic[] = [];
  const reported = new Set<string>();
  const sameValueEdges: { readonly to: number; readonly resource: string }[][] = [];

  const report = (code: string, severity: GolemDiagnosticSeverity, resource: string, text: string): void => {
    const place = options.locate?.(resource, '');
    const where = place?.where ?? `${options.documentName === undefined ? '' : `${options.documentName}: `}schema ${JSON.stringify(resource)} at `;
    const message = `${where}: ${text}`;
    const key = `${code}\0${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    diagnostics.push({
      code,
      severity,
      message,
      ...(place?.file === undefined ? {} : { file: place.file }),
      ...(place?.path === undefined ? {} : { path: place.path }),
    });
  };

  const importIndex = (entry: IrValidationImport): number => {
    const known = validationImports.findIndex(item => item.importPath === entry.importPath && item.exportName === entry.exportName);
    if (known >= 0) return known;
    validationImports.push({ importPath: entry.importPath, exportName: entry.exportName });
    return validationImports.length - 1;
  };

  const allocFunction = (name?: string): number => {
    const id = functions.length;
    functions.push({ id, ...(name === undefined ? {} : { name }), body: ALWAYS, collects: false, receives: false });
    sameValueEdges.push([]);
    return id;
  };

  // Pre-allocate function IDs for all direct roots so mutually recursive models resolve directly.
  const rootFnIds = new Map<string, number>();
  for (const id of directRoots.keys()) {
    rootFnIds.set(id, allocFunction(id));
  }

  // Run `lower()` on fallback/extra roots (if any), providing stub resources for any referenced direct roots.
  const fallbackRootFnIds = new Map<string, number>();
  if (fallbackRoots.size > 0 || (input.extraResources?.size ?? 0) > 0) {
    const resources = new Map<string, unknown>(input.extraResources ?? []);
    const stubMarkerToDirectId = new Map<string, number>();
    for (const ref of fallbackRefs) {
      const directFnId = rootFnIds.get(ref);
      if (directFnId !== undefined && !fallbackRoots.has(ref) && !resources.has(ref)) {
        resources.set(ref, { $id: ref });
        stubMarkerToDirectId.set(ref, directFnId);
      }
    }
    const lowered = lower(
      {
        roots: fallbackRoots,
        ...(resources.size === 0 ? {} : { resources }),
        ...(input.validations === undefined ? {} : { validations: input.validations }),
      },
      options,
    );
    for (const diagnostic of lowered.diagnostics) {
      const key = `${diagnostic.code}\0${diagnostic.message}`;
      if (!reported.has(key)) {
        reported.add(key);
        diagnostics.push(diagnostic);
      }
    }
    const importMap = lowered.module.validations.map(entry => importIndex(entry));
    const mapImport = (index: number): number => importMap[index] ?? index;
    const fnMap = new Map<number, number>();
    for (const fn of lowered.module.functions) {
      // If this function was created for one of our direct-root stubs, remap it directly to the direct function!
      const stubTarget = fn.name !== undefined ? stubMarkerToDirectId.get(fn.name) : undefined;
      if (stubTarget !== undefined && fn.body.kind === 'always') {
        fnMap.set(fn.id, stubTarget);
      } else {
        const newId = allocFunction(fn.name);
        fnMap.set(fn.id, newId);
      }
    }
    const mapFn = (id: number): number => fnMap.get(id) ?? id;
    for (const fn of lowered.module.functions) {
      const targetId = fnMap.get(fn.id);
      if (targetId === undefined) continue;
      if (fn.name !== undefined && stubMarkerToDirectId.has(fn.name) && fn.body.kind === 'always') continue;
      functions[targetId].body = remapSchema(fn.body, mapFn, mapImport);
      functions[targetId].collects = fn.collects;
      functions[targetId].receives = fn.receives;
    }
    for (const exp of lowered.module.exports) {
      const mapped = mapFn(exp.fn);
      fallbackRootFnIds.set(exp.name, mapped);
      rootFnIds.set(exp.name, mapped);
    }
  }

  // Now directly lower all direct roots into their pre-allocated IrFunctions!
  const lowerDescriptor = (
    raw: ModelTypeDescriptor,
    graph: SchemaGraph,
    resource: string,
    plane: 'model' | 'wire',
    keepPredicates: boolean,
    executableBindings: boolean,
    sameValue: { readonly to: number; readonly resource: string }[],
  ): IrSchema => {
    const descriptor = unwrapSdkNode(raw);
    if (plane === 'wire' && descriptor.serde !== undefined) {
      const wire = serdeWireDescriptor(descriptor.serde);
      if (wire !== undefined) {
        return lowerDescriptor(wire, graph, resource, 'wire', true, executableBindings, sameValue);
      }
    }

    const constraints = descriptor.constraints ?? [];
    const hasInteger = constraints.some(c => c.kind === 'integer');
    const checks: IrCheck[] = [];

    const lowerChild = (child: ModelTypeDescriptor): IrSchema =>
      lowerDescriptor(child, graph, resource, plane, keepPredicates, executableBindings, []);

    switch (descriptor.kind) {
      case 'any':
      case 'unknown':
        break;
      case 'never':
      case 'undefined':
        return NEVER;
      case 'null':
        checks.push({ kind: 'type', names: ['null'] });
        break;
      case 'boolean':
        checks.push({ kind: 'type', names: ['boolean'] });
        break;
      case 'string':
        checks.push({ kind: 'type', names: ['string'] });
        break;
      case 'number':
        checks.push({ kind: 'type', names: [hasInteger ? 'integer' : 'number'] });
        break;
      case 'bigint':
        throw new TypeError('bigint has no JSON representation; declare a TSerde wire codec.');
      case 'literal':
        if (holdsNonFiniteNumber(descriptor.value)) {
          report(VALIDATE_UNSUPPORTED_KEYWORD, GolemDiagnosticSeverity.Error, resource, 'the value of const is not valid: expected a JSON value; a number that is not finite has no JSON form');
        } else {
          checks.push({ kind: 'literal', values: [descriptor.value] });
        }
        break;
      case 'class-value': {
        if (plane === 'model' && descriptor.classRef !== undefined) {
          const valid = isRecord(descriptor.serde) && isRecord(descriptor.serde.valid) ? descriptor.serde.valid : undefined;
          if (descriptor.classRef.id === undefined) {
            checks.push({
              kind: 'class',
              name: descriptor.typeName,
              path: descriptor.classRef.path,
              ...(valid !== undefined && isRuntimeFunction(valid) ? { valid } : {}),
            });
          } else {
            const entry = input.validations?.get(descriptor.classRef.id);
            if (entry === undefined) {
              report(VALIDATE_UNKNOWN_VALIDATION, GolemDiagnosticSeverity.Error, resource, `the class ${JSON.stringify(descriptor.classRef.id)} is not among the classes to import`);
            } else {
              checks.push({
                kind: 'class',
                name: descriptor.typeName,
                path: descriptor.classRef.path,
                from: importIndex(entry),
              });
            }
          }
        }
        break;
      }
      case 'reference':
      case 'generated-model': {
        const refName = descriptor.kind === 'reference' ? descriptor.name : generatedModelShortName(descriptor.id);
        const isOpaque = opaqueReferenceIds.has(refName)
          || (descriptor.kind === 'generated-model' && opaqueReferenceIds.has(descriptor.id));
        if (isOpaque) {
          checks.push({ kind: 'type', names: ['object'] });
        } else {
          const targetCodecId = codecIdOf(refName, graph, 'schema reference')
            ?? (descriptor.kind === 'generated-model' ? codecIdOf(descriptor.id, graph, 'generated model schema reference') : undefined);
          if (targetCodecId === undefined) {
            throw new TypeError(`Cannot compile validators: schema reference ${JSON.stringify(refName)} is unresolved.`);
          }
          const targetEntry = compiledNodes.get(targetCodecId);
          const targetKey = plane === 'wire' && targetEntry !== undefined && !targetEntry.node.sameSchema
            ? `${targetCodecId}#wire`
            : targetCodecId;
          const targetFn = rootFnIds.get(targetKey);
          if (targetFn === undefined) {
            throw new TypeError(`Cannot compile validators: schema reference ${JSON.stringify(targetKey)} has no compiled function.`);
          }
          sameValue.push({ to: targetFn, resource });
          checks.push({ kind: 'call', fn: targetFn });
        }
        break;
      }
      case 'array': {
        checks.push({ kind: 'type', names: ['array'] });
        let minItems: number | undefined;
        let maxItems: number | undefined;
        let uniqueItems = false;
        for (const c of constraints) {
          if (c.kind === 'minItems') minItems = minItems === undefined ? c.value : Math.max(minItems, c.value);
          else if (c.kind === 'maxItems') maxItems = maxItems === undefined ? c.value : Math.min(maxItems, c.value);
          else if (c.kind === 'uniqueItems') uniqueItems = true;
        }
        const items = lowerChild(descriptor.item);
        checks.push({
          kind: 'array',
          prefixItems: [],
          items,
          closed: false,
          ...(minItems === undefined ? {} : { minItems }),
          ...(maxItems === undefined ? {} : { maxItems }),
          uniqueItems,
        });
        break;
      }
      case 'tuple': {
        checks.push({ kind: 'type', names: ['array'] });
        const prefixItems = descriptor.items.map(lowerChild);
        const closed = descriptor.rest === undefined;
        const items = descriptor.rest === undefined ? undefined : lowerChild(descriptor.rest.item);
        let minItems = descriptor.optionalFrom ?? descriptor.items.length;
        let maxItems: number | undefined = closed ? descriptor.items.length : undefined;
        let uniqueItems = false;
        for (const c of constraints) {
          if (c.kind === 'minItems') minItems = Math.max(minItems, c.value);
          else if (c.kind === 'maxItems') maxItems = maxItems === undefined ? c.value : Math.min(maxItems, c.value);
          else if (c.kind === 'uniqueItems') uniqueItems = true;
        }
        checks.push({
          kind: 'array',
          prefixItems,
          ...(items === undefined ? {} : { items }),
          closed,
          minItems,
          ...(maxItems === undefined ? {} : { maxItems }),
          uniqueItems,
        });
        break;
      }
      case 'object': {
        checks.push({ kind: 'type', names: ['object'] });
        const properties = Object.keys(descriptor.properties)
          .sort()
          .map(key => ({ key, schema: lowerChild(descriptor.properties[key]) }));
        const required = [...descriptor.required].sort();
        let additional: IrAdditional | undefined;
        if (descriptor.additionalProperties === false) {
          additional = { kind: 'forbid' };
        } else if (typeof descriptor.additionalProperties === 'object') {
          const schema = lowerChild(descriptor.additionalProperties);
          if (schema.kind !== 'always') additional = { kind: 'schema', schema };
        }
        let minProperties: number | undefined;
        let maxProperties: number | undefined;
        const depMap = new Map<string, Set<string>>();
        for (const c of constraints) {
          if (c.kind === 'minProperties') minProperties = minProperties === undefined ? c.value : Math.max(minProperties, c.value);
          else if (c.kind === 'maxProperties') maxProperties = maxProperties === undefined ? c.value : Math.min(maxProperties, c.value);
          else if (c.kind === 'dependentRequired') {
            for (const [trigger, keys] of Object.entries(c.value)) {
              let set = depMap.get(trigger);
              if (set === undefined) {
                set = new Set();
                depMap.set(trigger, set);
              }
              for (const k of keys) set.add(k);
            }
          }
        }
        const dependentRequired = [...depMap.entries()]
          .sort(([a], [b]) => compareText(a, b))
          .map(([trigger, keys]) => ({ trigger, keys: [...keys].sort() }));
        const checksKeys = required.length > 0
          || dependentRequired.some(entry => entry.keys.length > 0)
          || properties.some(property => property.schema.kind !== 'always');
        if (checksKeys || additional !== undefined || minProperties !== undefined || maxProperties !== undefined) {
          checks.push({
            kind: 'object',
            required,
            dependentRequired,
            properties,
            patternProperties: [],
            ...(additional === undefined ? {} : { additional }),
            ...(minProperties === undefined ? {} : { minProperties }),
            ...(maxProperties === undefined ? {} : { maxProperties }),
          });
        }
        break;
      }
      case 'union': {
        const present = descriptor.variants
          .map((variant, index) => ({ variant, index }))
          .filter(({ variant }) => variant.kind !== 'undefined');
        if (present.length === 0) break;
        const table = descriptor.discriminator;
        if (table !== undefined) {
          const prop = table.propertyName;
          const tags = present.map(({ index }) => table.variants[index]?.values ?? []);
          const branches = present.map(({ variant }, pos) => {
            const branchId = allocFunction();
            const branchEdges: { readonly to: number; readonly resource: string }[] = [];
            const tagValues = tags[pos];
            const tagCheck: IrCheck = {
              kind: 'object',
              required: [prop],
              dependentRequired: [],
              properties: [{ key: prop, schema: { kind: 'checks', checks: [{ kind: 'literal', values: tagValues }] } }],
              patternProperties: [],
            };
            const variantSchema = lowerDescriptor(variant, graph, resource, plane, keepPredicates, executableBindings, branchEdges);
            const branchChecks: IrCheck[] = variantSchema.kind === 'always'
              ? [tagCheck]
              : [tagCheck, { kind: 'allOf', branches: [variantSchema] }];
            functions[branchId].body = { kind: 'checks', checks: branchChecks };
            sameValueEdges[branchId] = branchEdges;
            sameValue.push({ to: branchId, resource });
            return branchId;
          });
          checks.push({
            kind: 'union',
            exactlyOne: true,
            branches,
            discriminator: { property: prop, tags },
          });
          break;
        }
        // Pure literal union collapses to a single IrLiteral check (matching lower.ts).
        const allLiterals = present.every(({ variant }) => {
          const v = unwrapSdkNode(variant);
          return v.kind === 'literal'
            && (v.constraints === undefined || v.constraints.length === 0)
            && (v.validations === undefined || v.validations.length === 0)
            && v.serde === undefined
            && !holdsNonFiniteNumber(v.value);
        });
        if (allLiterals) {
          const values = present.map(({ variant }) => (unwrapSdkNode(variant) as Extract<ModelTypeDescriptor, { readonly kind: 'literal' }>).value);
          if (allDistinct(values)) {
            checks.push({ kind: 'literal', values });
            break;
          }
        }
        if (present.length === 1) {
          const only = lowerDescriptor(present[0].variant, graph, resource, plane, keepPredicates, executableBindings, sameValue);
          if (only.kind !== 'always') checks.push({ kind: 'allOf', branches: [only] });
          break;
        }
        const branches = present.map(({ variant }) => {
          const branchId = allocFunction();
          const branchEdges: { readonly to: number; readonly resource: string }[] = [];
          functions[branchId].body = lowerDescriptor(variant, graph, resource, plane, keepPredicates, executableBindings, branchEdges);
          sameValueEdges[branchId] = branchEdges;
          sameValue.push({ to: branchId, resource });
          return branchId;
        });
        checks.push({ kind: 'union', exactlyOne: false, branches });
        break;
      }
      case 'intersection': {
        const scalar = descriptor.variants.find(v =>
          v.kind === 'string' || v.kind === 'number' || v.kind === 'boolean' || v.kind === 'null');
        if (scalar !== undefined && descriptor.variants.every(v => v === scalar || isBrandDescriptor(v))) {
          const loweredScalar = lowerDescriptor(scalar, graph, resource, plane, keepPredicates, executableBindings, sameValue);
          if (loweredScalar.kind === 'checks') checks.push(...loweredScalar.checks);
          else if (loweredScalar.kind === 'never') return NEVER;
        } else {
          const branches = descriptor.variants
            .map(v => lowerDescriptor(v, graph, resource, plane, keepPredicates, executableBindings, sameValue))
            .filter(b => b.kind !== 'always');
          if (branches.length > 0) checks.push({ kind: 'allOf', branches });
        }
        break;
      }
      default:
        return assertNever(descriptor);
    }

    // Apply scalar constraints (non-array/object ones, plus integer when descriptor wasn't 'number').
    if (constraints.length > 0) {
      if (hasInteger && descriptor.kind !== 'number') {
        const typeCheckIndex = checks.findIndex(c => c.kind === 'type');
        if (typeCheckIndex < 0) checks.unshift({ kind: 'type', names: ['integer'] });
      }
      let minLength: number | undefined;
      let maxLength: number | undefined;
      let pattern: string | undefined;
      let minimum: number | undefined;
      let exclusiveMinimum: number | undefined;
      let maximum: number | undefined;
      let exclusiveMaximum: number | undefined;
      let multipleOf: number | undefined;
      let format: string | undefined;
      let enumValues: readonly unknown[] | undefined;

      for (const c of constraints) {
        switch (c.kind) {
          case 'minLength': minLength = c.value; break;
          case 'maxLength': maxLength = c.value; break;
          case 'pattern': {
            const problem = patternError(c.value);
            if (problem === undefined) pattern = c.value;
            else report(VALIDATE_INVALID_PATTERN, GolemDiagnosticSeverity.Error, resource, `the pattern ${JSON.stringify(c.value)} is not a valid regular expression: ${problem}`);
            break;
          }
          case 'minimum': minimum = c.value; break;
          case 'exclusiveMinimum': exclusiveMinimum = c.value; break;
          case 'maximum': maximum = c.value; break;
          case 'exclusiveMaximum': exclusiveMaximum = c.value; break;
          case 'multipleOf': if (c.value > 0) multipleOf = c.value; break;
          case 'format': format = c.value; break;
          case 'enum': enumValues = c.values; break;
          case 'integer':
          case 'minItems':
          case 'maxItems':
          case 'uniqueItems':
          case 'minProperties':
          case 'maxProperties':
          case 'dependentRequired':
            break;
          case 'contains':
          case 'minContains':
          case 'maxContains':
          case 'propertyNames':
          case 'additionalProperties':
          case 'unevaluatedProperties':
          case 'items':
          case 'unevaluatedItems':
          case 'not':
          case 'patternProperties':
          case 'dependentSchemas':
          case 'oneOf':
          case 'allOf':
          case 'ifThenElse':
            break;
          default:
            return assertNever(c);
        }
      }

      if (enumValues !== undefined) {
        if (holdsNonFiniteNumber(enumValues)) {
          report(VALIDATE_UNSUPPORTED_KEYWORD, GolemDiagnosticSeverity.Error, resource, 'the value of enum is not valid: expected JSON values; a number that is not finite has no JSON form');
        } else {
          checks.push({ kind: 'literal', values: enumValues });
        }
      }
      if (minLength !== undefined || maxLength !== undefined || pattern !== undefined) {
        checks.push({ kind: 'string', minLength, maxLength, pattern });
      }
      if (minimum !== undefined || exclusiveMinimum !== undefined || maximum !== undefined || exclusiveMaximum !== undefined || multipleOf !== undefined) {
        checks.push({ kind: 'number', minimum, exclusiveMinimum, maximum, exclusiveMaximum, multipleOf });
      }
      if (format !== undefined) {
        if (isKnownFormat(format)) {
          checks.push({ kind: 'format', format });
        } else {
          const severity = options.unknownFormats === 'error' ? GolemDiagnosticSeverity.Error : GolemDiagnosticSeverity.Warning;
          report(VALIDATE_UNKNOWN_FORMAT, severity, resource, `the format ${JSON.stringify(format)} is not implemented${severity === GolemDiagnosticSeverity.Warning ? ' and is not checked' : ', so golem cannot check it.'}`);
        }
      }
    }

    const structural: IrSchema = checks.length === 0 ? ALWAYS : { kind: 'checks', checks };

    // Apply executable validations (TValidation) when enabled on this plane.
    if (executableBindings && keepPredicates && descriptor.validations !== undefined && descriptor.validations.length > 0) {
      const ids = [...new Set(descriptor.validations.map(validationBindingId))].sort();
      const calls: number[] = [];
      for (const id of ids) {
        const entry = input.validations?.get(id);
        if (entry === undefined) {
          report(VALIDATE_UNKNOWN_VALIDATION, GolemDiagnosticSeverity.Error, resource, `the validation function ${JSON.stringify(id)} is not among the functions to import`);
        } else {
          calls.push(importIndex(entry));
        }
      }
      if (calls.length > 0) {
        if (structural.kind === 'always') {
          return { kind: 'checks', checks: [{ kind: 'validation', calls }] };
        }
        const structFn = allocFunction();
        functions[structFn].body = structural;
        sameValue.push({ to: structFn, resource });
        return { kind: 'checks', checks: [{ kind: 'validation', fn: structFn, calls }] };
      }
    }

    return structural;
  };

  for (const [id, { entry, plane }] of directRoots) {
    const fnId = rootFnIds.get(id);
    if (fnId === undefined) continue;
    const edges: { readonly to: number; readonly resource: string }[] = [];
    functions[fnId].body = lowerDescriptor(
      entry.node.descriptor,
      entry.graph,
      id,
      plane,
      plane !== 'wire',
      entry.node.validation !== false,
      edges,
    );
    sameValueEdges[fnId] = edges;
  }

  // Detect same-value ref cycles among direct-lowered functions.
  const visited = new Set<number>();
  const active = new Set<number>();
  const visitCycle = (id: number): void => {
    visited.add(id);
    active.add(id);
    for (const edge of sameValueEdges[id] ?? []) {
      if (active.has(edge.to)) {
        report(VALIDATE_REF_CYCLE, GolemDiagnosticSeverity.Error, edge.resource, 'the $ref chain returns to a schema without reading any part of the value, so it cannot finish');
      } else if (!visited.has(edge.to)) {
        visitCycle(edge.to);
      }
    }
    active.delete(id);
  };
  for (let id = 0; id < functions.length; id++) if (!visited.has(id)) visitCycle(id);

  const exportNamesOrdered = [...new Set([...directRoots.keys(), ...fallbackRootFnIds.keys()])].sort();
  const exports = exportNamesOrdered.flatMap(name => {
    const fn = rootFnIds.get(name);
    return fn === undefined ? [] : [{ name, fn }];
  });

  return {
    module: { functions, validations: validationImports, exports },
    diagnostics,
  };
}
