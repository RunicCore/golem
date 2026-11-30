import { unescapeJsonPointerToken } from '../../json-pointer.js';
import { GENERATED_MODEL_SCHEMA_REF_PREFIX, MODEL_INSTANCE_KEYWORD } from '../../schema-keywords.js';
import { canonicalSchemaKey } from '../canonical-schema-key.js';
import { compareText, isRecord, type GolemProfile } from '../generator-core.js';
import { codecShortName, type SchemaGraph, type SchemaNode } from '../schema-graph.js';
import type { JsonSchema } from '../schema.js';

export interface GraphNodeEntry {
  readonly graph: SchemaGraph;
  readonly node: SchemaNode;
}

export interface GraphDefinitionTarget {
  readonly reference: string;
  readonly schema: JsonSchema;
}

export interface ExternalCodecAliasSource {
  readonly codecId: string;
  readonly aliases?: readonly string[];
}

export interface CodecAliasIndex {
  readonly entries: readonly GraphNodeEntry[];
  readonly compiledIds: ReadonlySet<string>;
  readonly compiledNodes: ReadonlyMap<string, GraphNodeEntry>;
  readonly globalAliases: ReadonlyMap<string, ReadonlySet<string>>;
  readonly localAliases: ReadonlyMap<SchemaGraph, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly localModelDefinitions: ReadonlyMap<SchemaGraph, ReadonlyMap<string, GraphDefinitionTarget>>;
  readonly localWireDefinitions: ReadonlyMap<SchemaGraph, ReadonlyMap<string, GraphDefinitionTarget>>;
  readonly opaqueReferenceIds: ReadonlySet<string>;
}

/** A copy of an object schema without its own `key`; any other value as it is. */
export function withoutKey(schema: unknown, key: string): unknown {
  if (!isRecord(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).filter(([name]) => name !== key));
}

export function localDefinitionName(reference: string): string | undefined {
  const prefix = '#/$defs/';
  if (!reference.startsWith(prefix)) return undefined;
  const segment = reference.slice(prefix.length);
  if (segment.length === 0 || segment.includes('/')) return undefined;
  return unescapeJsonPointerToken(segment);
}

export function ownedGraphDefinitions(
  value: unknown,
  preferredDefinitions: ReadonlyMap<string, GraphDefinitionTarget> | undefined,
): Map<string, GraphDefinitionTarget> {
  const owned = new Map<string, GraphDefinitionTarget>();
  if (!preferredDefinitions || !isRecord(value)) return owned;
  const definitions = Reflect.get(value, '$defs');
  if (!isRecord(definitions)) return owned;
  for (const [name, definition] of Object.entries(definitions)) {
    const target = preferredDefinitions.get(name);
    if (target
      && canonicalSchemaKey(withoutKey(target.schema, '$defs'))
        === canonicalSchemaKey(withoutKey(definition, '$defs'))) {
      owned.set(name, target);
    }
  }
  return owned;
}

export function schemaNodeAliases(node: SchemaNode): readonly string[] {
  return [...new Set([node.codecId, node.id, node.name, codecShortName(node.name)])];
}

function addAlias(target: Map<string, Set<string>>, alias: string, codecId: string): void {
  let codecIds = target.get(alias);
  if (codecIds === undefined) {
    codecIds = new Set();
    target.set(alias, codecIds);
  }
  codecIds.add(codecId);
}

export function collectGraphNodeEntries(graphs: readonly SchemaGraph[]): GraphNodeEntry[] {
  return graphs
    .flatMap(graph => [...graph.nodes.values()].map(node => ({ graph, node })))
    .sort((left, right) => compareText(left.node.codecId, right.node.codecId) || compareText(left.node.id, right.node.id));
}

/**
 * The codecs compiled from `graphs`: every validating node and every reachable non-off node.
 * A codec that sets `validation: false` stays out: schemas referencing it leave its structure open.
 * A project with `defaultValidation === false` compiles none.
 */
export function compiledGraphCodecIds(
  graphs: readonly SchemaGraph[],
  defaultValidation: GolemProfile['validation'],
): ReadonlySet<string> {
  return compiledCodecIdsFromEntries(collectGraphNodeEntries(graphs), defaultValidation);
}

function compiledCodecIdsFromEntries(
  entries: readonly GraphNodeEntry[],
  defaultValidation: GolemProfile['validation'],
): ReadonlySet<string> {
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
      // A reference node stands for the codec another graph of the job owns.
      const target = reached.kind === 'reference' ? own.get(reached.codecId) : { node: reached, graph: entry.graph };
      if (target !== undefined && target.node.validation !== false) pending.push(target);
    }
  }
  return compiled;
}

/**
 * Build the shared alias and definition index for `graphs` and optional `externalCodecs`.
 * Only compiled nodes (`compiledIds.has(node.codecId)`) are indexed into alias tables so
 * `validation: false` or uncompiled nodes never pollute alias resolution or cause false ambiguity.
 */
export function buildCodecAliasIndex(
  graphs: readonly SchemaGraph[],
  defaultValidation: GolemProfile['validation'],
  externalCodecs: readonly ExternalCodecAliasSource[] = [],
): CodecAliasIndex {
  const entries = collectGraphNodeEntries(graphs);
  const compiledIds = compiledCodecIdsFromEntries(entries, defaultValidation);
  const compiledNodes = new Map<string, GraphNodeEntry>();
  const globalAliases = new Map<string, Set<string>>();
  const localAliases = new Map<SchemaGraph, Map<string, Set<string>>>();
  const localModelDefinitions = new Map<SchemaGraph, Map<string, GraphDefinitionTarget>>();
  const localWireDefinitions = new Map<SchemaGraph, Map<string, GraphDefinitionTarget>>();
  const opaqueReferenceIds = new Set<string>();

  for (const graph of graphs) {
    const graphAliases = new Map<string, Set<string>>();
    localAliases.set(graph, graphAliases);
    const modelDefinitions = new Map<string, GraphDefinitionTarget>();
    const wireDefinitions = new Map<string, GraphDefinitionTarget>();
    localModelDefinitions.set(graph, modelDefinitions);
    localWireDefinitions.set(graph, wireDefinitions);
    for (const node of graph.nodes.values()) {
      if (node.validation === false) {
        opaqueReferenceIds.add(node.codecId);
        opaqueReferenceIds.add(node.name);
        opaqueReferenceIds.add(node.id);
      }
      if (node.kind === 'reference' || !compiledIds.has(node.codecId)) continue;
      for (const alias of schemaNodeAliases(node)) {
        addAlias(graphAliases, alias, node.codecId);
        addAlias(globalAliases, alias, node.codecId);
      }
      modelDefinitions.set(node.codecId, {
        reference: node.codecId,
        schema: node.modelJsonSchema ?? node.jsonSchema,
      });
      wireDefinitions.set(node.codecId, {
        reference: node.sameSchema ? node.codecId : `${node.codecId}#wire`,
        schema: node.jsonSchema,
      });
    }
    for (const node of graph.nodes.values()) {
      if (node.descriptor.kind !== 'generated-model') continue;
      const externalId = node.descriptor.id;
      const exact = externalCodecs.filter(codec => codec.codecId === externalId || codec.aliases?.includes(externalId));
      const externalAlias = externalId.includes('/') ? externalId.slice(externalId.lastIndexOf('/') + 1) : externalId;
      const placeholder = externalAlias.replace(/[^A-Za-z0-9_]/g, '_');
      for (const codec of exact) {
        addAlias(graphAliases, placeholder, codec.codecId);
      }
    }
  }
  for (const entry of entries) {
    if (entry.node.kind === 'reference' || !compiledIds.has(entry.node.codecId)) continue;
    if (!compiledNodes.has(entry.node.codecId)) compiledNodes.set(entry.node.codecId, entry);
  }
  for (const codec of externalCodecs) {
    addAlias(globalAliases, codec.codecId, codec.codecId);
    for (const alias of codec.aliases ?? []) addAlias(globalAliases, alias, codec.codecId);
  }

  return {
    entries,
    compiledIds,
    compiledNodes,
    globalAliases,
    localAliases,
    localModelDefinitions,
    localWireDefinitions,
    opaqueReferenceIds,
  };
}

export interface ResolveCodecIdOptions {
  readonly hasExact: (id: string) => boolean;
  readonly preferredAliases?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly globalAliases: ReadonlyMap<string, ReadonlySet<string>>;
  readonly place: string;
}

/**
 * The one codec id `name` stands for, from `preferredAliases` or `globalAliases`; a name that
 * `hasExact` accepts is its own. Throws on ambiguity; returns undefined when unresolved.
 */
export function resolveCodecId(name: string, options: ResolveCodecIdOptions): string | undefined {
  if (options.hasExact(name)) return name;
  const candidates = options.preferredAliases?.get(name)
    ?? options.preferredAliases?.get(codecShortName(name))
    ?? options.globalAliases.get(name)
    ?? options.globalAliases.get(codecShortName(name));
  if (candidates && candidates.size > 1) {
    throw new TypeError(
      `Cannot compile validators: ${options.place} ${JSON.stringify(name)} `
      + `is ambiguous between codec identities ${[...candidates].sort().map(id => JSON.stringify(id)).join(', ')}. `
      + 'Regenerate the referenced model manifest with an unambiguous codec identity.',
    );
  }
  return candidates?.values().next().value;
}

export interface RewriteSchemaReferencesOptions {
  readonly hasSchema: (id: string) => boolean;
  readonly preferredAliases?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly globalAliases: ReadonlyMap<string, ReadonlySet<string>>;
  readonly preferredDefinitions?: ReadonlyMap<string, GraphDefinitionTarget>;
  readonly wire: boolean;
  readonly throwOnCycle?: boolean;
}

/**
 * Rewrite `golem:model:*` references, `golemModelInstance` codec ids, and owned local `#/$defs/*`
 * references inside a JSON Schema tree so referenced models are never duplicated across roots.
 */
export function rewriteSchemaReferences(
  value: unknown,
  options: RewriteSchemaReferencesOptions,
): unknown {
  const { hasSchema, preferredAliases, globalAliases, preferredDefinitions, wire, throwOnCycle = false } = options;
  const ownedDefinitions = ownedGraphDefinitions(value, preferredDefinitions);

  const codecIdOf = (name: string, place: string): string | undefined =>
    resolveCodecId(name, { hasExact: hasSchema, preferredAliases, globalAliases, place });

  const withInstanceCodecIds = (instance: unknown): unknown => {
    if (!isRecord(instance)) return instance;
    const { of, among } = instance;
    const idOf = (name: unknown): unknown => (typeof name === 'string'
      ? codecIdOf(name, `the ${MODEL_INSTANCE_KEYWORD} model name`) ?? name
      : name);
    return {
      ...instance,
      ...(of === undefined ? {} : { of: idOf(of) }),
      ...(Array.isArray(among) ? { among: among.map(idOf) } : {}),
    };
  };

  const active = new WeakSet<object>();
  const visit = (current: unknown, root = false, localReferences = true): unknown => {
    if (!Array.isArray(current) && !isRecord(current)) return current;
    if (active.has(current)) {
      if (throwOnCycle) throw new TypeError('Cyclic schema data cannot be compiled into validators.');
      return current;
    }
    active.add(current);
    try {
      if (Array.isArray(current)) return current.map(item => visit(item, false, localReferences));
      const nestedResource = !root && Object.hasOwn(current, '$id');
      const resolveLocalReferences = localReferences && !nestedResource;
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, item] of Object.entries(current)) {
        if (key === '$ref' && typeof item === 'string' && item.startsWith(GENERATED_MODEL_SCHEMA_REF_PREFIX)) {
          const reference = item.slice(GENERATED_MODEL_SCHEMA_REF_PREFIX.length);
          const hash = reference.indexOf('#');
          // A residual reference names its own plane (`Name#model-only`).
          const name = hash < 0 ? reference : reference.slice(0, hash);
          const residualPlane = hash < 0 ? undefined : reference.slice(hash);
          const codecId = codecIdOf(name, 'generated model schema reference');
          if (codecId === undefined || !hasSchema(codecId)) {
            throw new TypeError(
              `Cannot compile validators: generated model schema reference ${JSON.stringify(name)} is unresolved.`,
            );
          }
          if (residualPlane !== undefined) {
            const target = `${codecId}${residualPlane}`;
            if (!hasSchema(target)) {
              throw new TypeError(
                `Cannot compile validators: residual schema ${JSON.stringify(target)} is unresolved. `
                + 'Regenerate the referenced model manifest so it publishes residual schemas.',
              );
            }
            result[key] = target;
            continue;
          }
          // A wire schema refers to the model's wire schema when it has one.
          result[key] = wire && hasSchema(`${codecId}#wire`) ? `${codecId}#wire` : codecId;
          continue;
        }
        if (key === MODEL_INSTANCE_KEYWORD) {
          result[key] = withInstanceCodecIds(item);
          continue;
        }
        if (key === '$ref' && resolveLocalReferences && typeof item === 'string') {
          const name = localDefinitionName(item);
          const target = name === undefined ? undefined : ownedDefinitions.get(name);
          if (target) {
            result[key] = target.reference;
            continue;
          }
        }
        if (key === '$defs' && isRecord(item)) {
          const definitions: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
          for (const [name, definition] of Object.entries(item)) {
            if (root && ownedDefinitions.has(name)) continue;
            definitions[name] = visit(definition, false, resolveLocalReferences);
          }
          result[key] = definitions;
          continue;
        }
        result[key] = visit(item, false, resolveLocalReferences);
      }
      return result;
    } finally {
      active.delete(current);
    }
  };
  return visit(value, true);
}
