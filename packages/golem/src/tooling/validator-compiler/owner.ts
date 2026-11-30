import type { IrCheck, IrObject, IrProperty, IrSchema } from './ir.js';

/**
 * Stamp `ownerPrefix` on the root `IrObject` check of a named declaration and `owner` (`<Decl>.<field>`) on each
 * declared `IrProperty`. Anonymous inline objects receive neither `ownerPrefix` nor `owner`.
 */
export function stampObjectOwner(object: IrObject, declName: string): IrObject {
  const properties: IrProperty[] = object.properties.map(property => ({
    ...property,
    owner: `${declName}.${property.key}`,
  }));
  return {
    ...object,
    ownerPrefix: declName,
    properties,
  };
}

/**
 * Propagate `declName` to the root object check(s) of a named model schema, following same-value `allOf` and
 * `validation` wrappers without descending into child properties or array items.
 */
export function stampRootSchemaOwner(
  schema: IrSchema,
  declName: string,
  functions: readonly { body: IrSchema }[],
  seen: Set<number> = new Set(),
): IrSchema {
  if (schema.kind !== 'checks') return schema;
  let changed = false;
  const checks: IrCheck[] = schema.checks.map(check => {
    if (check.kind === 'object') {
      changed = true;
      return stampObjectOwner(check, declName);
    }
    if (check.kind === 'allOf') {
      const branches = check.branches.map(branch => stampRootSchemaOwner(branch, declName, functions, seen));
      if (branches.some((branch, index) => branch !== check.branches[index])) {
        changed = true;
        return { kind: 'allOf', branches };
      }
      return check;
    }
    if (check.kind === 'validation' && check.fn !== undefined && !seen.has(check.fn)) {
      seen.add(check.fn);
      const target = functions[check.fn];
      if (target !== undefined) {
        target.body = stampRootSchemaOwner(target.body, declName, functions, seen);
      }
      return check;
    }
    return check;
  });
  return changed ? { kind: 'checks', checks } : schema;
}

/**
 * Apply `modelOwners` (root schema id -> declaration name) to every matching exported root in `functions`.
 * Used by both `lower-descriptors.ts` and `lower.ts`. When `modelOwners` is undefined, does nothing so
 * validators without `issueMessages` remain byte-identical.
 */
export function applyModelOwners(
  functions: readonly { body: IrSchema }[],
  exports: readonly { readonly name: string; readonly fn: number }[],
  modelOwners: Readonly<Record<string, string>> | undefined,
): void {
  if (modelOwners === undefined) return;
  for (const exp of exports) {
    const declName = modelOwners[exp.name];
    if (declName === undefined) continue;
    const fn = functions[exp.fn];
    if (fn === undefined) continue;
    fn.body = stampRootSchemaOwner(fn.body, declName, functions);
  }
}
