import { join } from 'node:path';
import { compareText, isInsideDirectory, type GolemArtifact } from '@exprtlabs/golem/generator-api';
import {
  assertNever,
  canonicalPath,
  displayPath,
  fieldIssueKey,
  ISSUE_MESSAGE_TEMPLATES,
  type IssueMessageTemplate,
  type SharedIssueKey,
} from '@exprtlabs/golem/internal/generator-support';
import type { SchemaGraph } from '@exprtlabs/golem/internal/schema-graph';
import type { IrCheck, IrModule, IrSchema } from '@exprtlabs/golem/internal/validator-compiler';
import { PACKAGE_VERSION } from './package-info.js';
import { ISSUE_MESSAGES_FILENAME, type IssueMessagesConfig } from './plan.js';
import type { SourceModelGraph } from './emit.js';

const CODE_DUPLICATE_MODEL_OWNER = 'RUNM1093';

const ALWAYS_SHARED_KEYS: readonly SharedIssueKey[] = [
  'golem.unknownKey',
  'golem.invalid_json',
  'golem.deserialization',
  'golem.deserialization.unknownDiscriminator',
  'golem.deserialization.maxDepth',
  'golem.deserialization.expectedObject',
  'golem.deserialization.invalidDate',
  'golem.deserialization.invalidTemporal',
  'golem.deserialization.expectedType',
];

export interface ModelGraphPair {
  readonly graph: SourceModelGraph;
  readonly schemaGraph: SchemaGraph;
}

/**
 * Builds the `rootSchemaId -> declarationName` map for `model.issueMessages` owner stamping,
 * rejecting duplicate declaration names across distinct compiled models with `RUNM1093`.
 */
export function buildModelOwners(
  pairs: readonly ModelGraphPair[],
  compiledCodecIds: ReadonlySet<string>,
): Readonly<Record<string, string>> {
  const seenNames = new Map<string, { readonly source: string; readonly codecId: string }>();
  const owners: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const { graph, schemaGraph } of pairs) {
    for (const specification of graph.emitted) {
      if (graph.siblings.includes(specification)) continue;
      const descriptor = graph.definitions[specification.name];
      const node = descriptor ? schemaGraph.nodeFor(descriptor, specification.name) : undefined;
      if (!node || !compiledCodecIds.has(node.codecId)) continue;
      const existing = seenNames.get(specification.name);
      if (existing !== undefined && existing.codecId !== node.codecId) {
        throw new Error(
          `${CODE_DUPLICATE_MODEL_OWNER}: Duplicate model declaration name "${specification.name}" in ${displayPath(existing.source)} and ${displayPath(graph.source)}. Rename one of the declarations when model.issueMessages is enabled.`,
        );
      }
      seenNames.set(specification.name, { source: graph.source, codecId: node.codecId });
      owners[node.codecId] = specification.name;
      if (!node.sameSchema) owners[`${node.codecId}#wire`] = specification.name;
      if (node.modelOnlyJsonSchema !== undefined) owners[`${node.codecId}#model-only`] = specification.name;
      if (node.wireOnlyJsonSchema !== undefined) owners[`${node.codecId}#wire-only`] = specification.name;
      owners[`${node.codecId}#model-guarded`] = specification.name;
      owners[`${node.codecId}#model-unguarded`] = specification.name;
      owners[`${node.codecId}#wire-unguarded`] = specification.name;
    }
  }
  return owners;
}

interface CollectedKeys {
  readonly shared: Set<SharedIssueKey>;
  readonly fields: Set<string>;
}

function collectKeysFromRoot(ir: IrModule, rootFnId: number, out: CollectedKeys): void {
  const visited = new Set<string>();

  const addField = (owner: string | undefined, code: string): void => {
    if (owner !== undefined) out.fields.add(fieldIssueKey(owner, code));
  };

  const visitFn = (fnId: number, activeOwner: string | undefined): void => {
    const key = `${fnId}\0${activeOwner ?? ''}`;
    if (visited.has(key)) return;
    visited.add(key);
    const fn = ir.functions[fnId];
    if (fn === undefined) return;
    visitSchema(fn.body, activeOwner);
  };

  const visitSchema = (schema: IrSchema, activeOwner: string | undefined): void => {
    if (schema.kind === 'always') return;
    if (schema.kind === 'never') {
      out.shared.add('golem.never');
      addField(activeOwner, 'never');
      return;
    }
    for (const check of schema.checks) visitCheck(check, activeOwner);
  };

  const visitCheck = (check: IrCheck, activeOwner: string | undefined): void => {
    switch (check.kind) {
      case 'type':
        out.shared.add(check.names.includes('integer') ? 'golem.type.integer' : 'golem.type');
        addField(activeOwner, 'type');
        return;
      case 'instance':
      case 'class':
        out.shared.add('golem.instance');
        addField(activeOwner, 'instance');
        return;
      case 'literal':
        out.shared.add('golem.literal');
        addField(activeOwner, 'literal');
        return;
      case 'format':
        out.shared.add(check.format === 'int64' ? 'golem.format.int64' : 'golem.format');
        addField(activeOwner, 'format');
        return;
      case 'string':
        if (check.minLength !== undefined) {
          out.shared.add('golem.tooSmall.length.inclusive');
          addField(activeOwner, 'tooSmall');
        }
        if (check.maxLength !== undefined) {
          out.shared.add('golem.tooBig.length.inclusive');
          addField(activeOwner, 'tooBig');
        }
        if (check.pattern !== undefined) {
          out.shared.add('golem.pattern');
          addField(activeOwner, 'pattern');
        }
        return;
      case 'number':
        if (check.minimum !== undefined) {
          out.shared.add('golem.tooSmall.value.inclusive');
          addField(activeOwner, 'tooSmall');
        }
        if (check.exclusiveMinimum !== undefined) {
          out.shared.add('golem.tooSmall.value.exclusive');
          addField(activeOwner, 'tooSmall');
        }
        if (check.maximum !== undefined) {
          out.shared.add('golem.tooBig.value.inclusive');
          addField(activeOwner, 'tooBig');
        }
        if (check.exclusiveMaximum !== undefined) {
          out.shared.add('golem.tooBig.value.exclusive');
          addField(activeOwner, 'tooBig');
        }
        if (check.multipleOf !== undefined) {
          out.shared.add('golem.multipleOf');
          addField(activeOwner, 'multipleOf');
        }
        return;
      case 'array':
        if (check.minItems !== undefined) {
          out.shared.add('golem.tooSmall.items.inclusive');
          addField(activeOwner, 'tooSmall');
        }
        if (check.maxItems !== undefined || check.closed) {
          out.shared.add('golem.tooBig.items.inclusive');
          addField(activeOwner, 'tooBig');
        }
        if (check.uniqueItems) {
          out.shared.add('golem.unique');
          addField(activeOwner, 'unique');
        }
        if (check.contains !== undefined) {
          if (check.contains.min > 0) {
            out.shared.add('golem.tooSmall.matches.inclusive');
            addField(activeOwner, 'tooSmall');
          }
          if (check.contains.max !== undefined) {
            out.shared.add('golem.tooBig.matches.inclusive');
            addField(activeOwner, 'tooBig');
          }
        }
        // Array hole checks report a `type` issue at the item index.
        out.shared.add('golem.type');
        addField(activeOwner, 'type');
        for (const item of check.prefixItems) visitSchema(item, activeOwner);
        if (check.items !== undefined) visitSchema(check.items, activeOwner);
        return;
      case 'object':
        if (check.minProperties !== undefined) {
          out.shared.add('golem.tooSmall.properties.inclusive');
          addField(activeOwner, 'tooSmall');
        }
        if (check.maxProperties !== undefined) {
          out.shared.add('golem.tooBig.properties.inclusive');
          addField(activeOwner, 'tooBig');
        }
        for (const key of check.required) {
          out.shared.add('golem.required');
          if (check.ownerPrefix !== undefined) addField(`${check.ownerPrefix}.${key}`, 'required');
        }
        for (const dep of check.dependentRequired) {
          for (const key of dep.keys) {
            out.shared.add('golem.required');
            if (check.ownerPrefix !== undefined) addField(`${check.ownerPrefix}.${key}`, 'required');
          }
        }
        if (check.additional?.kind === 'forbid') {
          out.shared.add('golem.unknownKey');
        } else if (check.additional?.kind === 'schema') {
          visitSchema(check.additional.schema, undefined);
        }
        if (check.propertyNames !== undefined) {
          out.shared.add('golem.invalidKey');
        }
        for (const property of check.properties) {
          visitSchema(property.schema, property.owner);
        }
        for (const patternProperty of check.patternProperties) {
          visitSchema(patternProperty.schema, undefined);
        }
        return;
      case 'call':
        visitFn(check.fn, activeOwner);
        return;
      case 'allOf':
        for (const branch of check.branches) visitSchema(branch, activeOwner);
        return;
      case 'union':
        if (check.discriminator !== undefined) {
          out.shared.add('golem.literal');
          addField(activeOwner, 'literal');
          if (check.discriminator.optional) {
            out.shared.add('golem.union.none');
            out.shared.add('golem.union.multiple');
            addField(activeOwner, 'union');
          }
          for (const branch of check.branches) visitFn(branch, activeOwner);
        } else {
          out.shared.add('golem.union.none');
          if (check.exactlyOne) out.shared.add('golem.union.multiple');
          addField(activeOwner, 'union');
        }
        return;
      case 'not':
        out.shared.add('golem.not');
        addField(activeOwner, 'not');
        return;
      case 'conditional':
        if (check.then !== undefined) visitFn(check.then, activeOwner);
        if (check.else !== undefined) visitFn(check.else, activeOwner);
        return;
      case 'dependentSchemas':
        for (const entry of check.entries) visitFn(entry.fn, activeOwner);
        return;
      case 'unevaluatedProperties':
        if (check.schema.kind === 'never') out.shared.add('golem.unknownKey');
        else visitSchema(check.schema, undefined);
        return;
      case 'unevaluatedItems':
        if (check.schema.kind === 'never') {
          out.shared.add('golem.tooBig.items.inclusive');
          addField(activeOwner, 'tooBig');
        } else {
          visitSchema(check.schema, activeOwner);
        }
        return;
      case 'validation':
        if (check.fn !== undefined) visitFn(check.fn, activeOwner);
        if (check.calls.some((call) => call.kind === 'string_guard')) {
          out.shared.add('golem.string_guard');
        }
        if (check.calls.some((call) => call.kind === 'custom')) {
          out.shared.add('golem.custom');
          addField(activeOwner, 'custom');
        }
        return;
      default:
        return assertNever(check);
    }
  };

  visitFn(rootFnId, undefined);
}

function declareTranslatorLine(fnName: string): string {
  const signature = '(key: string, options?: object) => string';
  const parts = fnName.split('.');
  if (parts.length === 1) return `declare const ${fnName}: ${signature};`;
  const [root, ...rest] = parts;
  let type = signature;
  for (let index = rest.length - 1; index >= 0; index--) {
    type = `{ readonly ${rest[index]}: ${type} }`;
  }
  return `declare const ${root}: ${type};`;
}

function formatSharedCall(fnName: string, key: SharedIssueKey): string {
  const template: IssueMessageTemplate = ISSUE_MESSAGE_TEMPLATES[key];
  if (template.plural) {
    return `${fnName}(${JSON.stringify(key)}, { count: 0, defaultValue_one: ${JSON.stringify(template.defaultValue_one)}, defaultValue_other: ${JSON.stringify(template.defaultValue_other)} });`;
  }
  return `${fnName}(${JSON.stringify(key)}, { defaultValue: ${JSON.stringify(template.defaultValue)} });`;
}

function formatScanFile(
  fnName: string,
  sharedKeys: readonly SharedIssueKey[],
  fieldKeys: readonly string[],
): string {
  const lines: string[] = [
    `/* Generated by @exprtlabs/golem-model ${PACKAGE_VERSION}. Do not edit. */`,
    '// Scan-only file for i18n key extraction. Do not import at runtime.',
    'export {};',
    declareTranslatorLine(fnName),
    '',
  ];
  for (const key of sharedKeys) {
    lines.push(formatSharedCall(fnName, key));
  }
  if (sharedKeys.length > 0 && fieldKeys.length > 0) lines.push('');
  for (const key of fieldKeys) {
    lines.push(`${fnName}(${JSON.stringify(key)}, { defaultValue: '' });`);
  }
  return `${lines.join('\n')}\n`;
}

function matchingPackageDir(source: string, packages: readonly string[]): string | undefined {
  const canonical = canonicalPath(source);
  let best: string | undefined;
  for (const pkgDir of packages) {
    if (isInsideDirectory(pkgDir, source) || isInsideDirectory(pkgDir, canonical)) {
      if (best === undefined || pkgDir.length > best.length) best = pkgDir;
    }
  }
  return best;
}

export interface EmitIssueMessagesOptions {
  readonly config: IssueMessagesConfig;
  readonly ir: IrModule | undefined;
  readonly pairs: readonly ModelGraphPair[];
  readonly compiledCodecIds: ReadonlySet<string>;
}

/**
 * Emits scan-only TypeScript files containing all reachable shared keys and field keys
 * partitioned across `config.packages` and the root `config.output` with zero duplicate keys.
 */
export function emitIssueMessageScanFiles({
  config,
  ir,
  pairs,
  compiledCodecIds,
}: EmitIssueMessagesOptions): readonly GolemArtifact[] {
  const exportFnByName = new Map<string, number>();
  if (ir !== undefined) {
    for (const exp of ir.exports) exportFnByName.set(exp.name, exp.fn);
  }

  const packageBuckets = new Map<string, CollectedKeys>();
  const sortedPackages = [...config.packages].sort(compareText);
  for (const pkgDir of sortedPackages) {
    packageBuckets.set(pkgDir, { shared: new Set(), fields: new Set() });
  }
  const rootBucket: CollectedKeys = { shared: new Set(ALWAYS_SHARED_KEYS), fields: new Set() };

  for (const { graph, schemaGraph } of pairs) {
    const pkgDir = matchingPackageDir(graph.source, sortedPackages);
    const bucket = pkgDir === undefined ? rootBucket : (packageBuckets.get(pkgDir) ?? rootBucket);
    for (const specification of graph.emitted) {
      if (graph.siblings.includes(specification)) continue;
      const descriptor = graph.definitions[specification.name];
      const node = descriptor ? schemaGraph.nodeFor(descriptor, specification.name) : undefined;
      if (!node || !compiledCodecIds.has(node.codecId)) continue;
      const rootIds = [
        node.codecId,
        ...(node.sameSchema ? [] : [`${node.codecId}#wire`]),
        ...(node.modelOnlyJsonSchema === undefined ? [] : [`${node.codecId}#model-only`]),
        ...(node.wireOnlyJsonSchema === undefined ? [] : [`${node.codecId}#wire-only`]),
        `${node.codecId}#model-guarded`,
        `${node.codecId}#model-unguarded`,
        `${node.codecId}#wire-unguarded`,
      ];
      if (ir !== undefined) {
        for (const rootId of rootIds) {
          const fnId = exportFnByName.get(rootId);
          if (fnId !== undefined) collectKeysFromRoot(ir, fnId, bucket);
        }
      }
    }
  }

  const emittedShared = new Set<SharedIssueKey>();
  const emittedFields = new Set<string>();
  const artifacts: GolemArtifact[] = [];

  for (const pkgDir of sortedPackages) {
    const bucket = packageBuckets.get(pkgDir);
    if (bucket === undefined) continue;
    const shared = [...bucket.shared].filter(key => !emittedShared.has(key)).sort(compareText);
    const fields = [...bucket.fields].filter(key => !emittedFields.has(key)).sort(compareText);
    for (const key of shared) emittedShared.add(key);
    for (const key of fields) emittedFields.add(key);
    artifacts.push({
      path: join(pkgDir, ISSUE_MESSAGES_FILENAME),
      content: formatScanFile(config.function, shared, fields),
    });
  }

  const rootShared = [...rootBucket.shared].filter(key => !emittedShared.has(key)).sort(compareText);
  const rootFields = [...rootBucket.fields].filter(key => !emittedFields.has(key)).sort(compareText);
  artifacts.push({
    path: config.output,
    content: formatScanFile(config.function, rootShared, rootFields),
  });

  return artifacts;
}
