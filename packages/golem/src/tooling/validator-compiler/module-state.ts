import { code, identifier as identifierCode, literal as literalCode, type Code } from '../code.js';
import type { Notation } from './function-names.js';
import type { IrValidationImport } from './ir.js';

/** Module-level state the function bodies add to while they are emitted. */
export class ModuleState {
  private readonly declarations: Code[] = [];
  /** The name of each declared constant, by what it holds: one constant serves every use of the same value. */
  private readonly constants = new Map<string, Code>();
  private discardName: Code | undefined;
  private imports: readonly IrValidationImport[] = [];
  private stringGuardImportIndex: number | undefined;

  public constructor(public readonly notation: Notation) {}
  /** The imports whose name the emitted code uses: a module imports no more than that. */
  private readonly usedImports = new Set<number>();

  public importValidations(imports: readonly IrValidationImport[], stringGuardImport?: number): void {
    this.imports = imports;
    this.stringGuardImportIndex = stringGuardImport;
  }

  /** The issue code emitted when validation import `index` fails: `'string_guard'` for the project string guard, `'custom'` otherwise. */
  public validationIssueCode(index: number): 'string_guard' | 'custom' {
    return index === this.stringGuardImportIndex ? 'string_guard' : 'custom';
  }

  /** The local name of the validation function at `index` of the module's imports. */
  public validationFunction(index: number): Code {
    this.usedImports.add(index);
    return identifierCode(`v${index}`);
  }

  /** The export name of the validation function at `index` of the module's imports, in the file it is imported from. */
  public validationExport(index: number): string {
    const entry = this.imports[index];
    if (entry === undefined) throw new Error(`The validator compiler has no validation function at index ${index}.`);
    return entry.exportName;
  }

  /**
   * Declares a module-level constant and returns its name. A constant that holds the same value, as `key` says, is
   * declared once. Every initializer is a call or a `new`, so it carries the annotation that lets a bundler drop the
   * constant with the validator that alone uses it; a call among its arguments carries the annotation too, as a bundler
   * keeps a pure call whose arguments may have side effects. An expression that holds a runtime part has no text to
   * compare, so every constant comes with its `key`. `type` is the annotation of a constant whose initializer has no type
   * of its own (`JSON.parse`); the others pass nothing.
   */
  public constant(prefix: string, type: Code, expression: Code, key: string): Code {
    const identity = `${prefix}\u0000${key}`;
    const known = this.constants.get(identity);
    if (known !== undefined) return known;
    const name = identifierCode(`${prefix}${this.declarations.length}`);
    this.declarations.push(code`const ${name}${type} = /*#__PURE__*/ ${expression};`);
    this.constants.set(identity, name);
    return name;
  }

  /** Shared module-level scratch issue array for non-recording union checks, declared lazily only when used. */
  public discardIssues(): Code {
    if (this.discardName !== undefined) return this.discardName;
    const name = identifierCode(`discard${this.declarations.length}`);
    this.declarations.push(code`const ${name}${this.notation.issues} = [];`);
    this.discardName = name;
    return name;
  }

  /** The import line of each import the module uses: a validation function it calls, or a class it tests by `instanceof`. */
  public validationImports(): readonly Code[] {
    return this.imports.flatMap((entry, index) => {
      if (!this.usedImports.has(index)) return [];
      const exported = /^[A-Za-z_$][\w$]*$/.test(entry.exportName) ? identifierCode(entry.exportName) : literalCode(entry.exportName);
      return [code`import { ${exported} as ${this.validationFunction(index)} } from ${literalCode(entry.importPath)};`];
    });
  }

  /** The declaration of each module-level constant. */
  public constantDeclarations(): readonly Code[] {
    return this.declarations;
  }
}

/** The module constant that holds the regular expression of `pattern`; it has no `g` flag, so a test leaves no `lastIndex`. */
export function patternExpression(state: ModuleState, pattern: string): Code {
  return state.constant('pattern', code``, code`new RegExp(${literalCode(pattern)}, 'u')`, pattern);
}
