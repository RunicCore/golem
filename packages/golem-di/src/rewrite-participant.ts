// The rewrite participant of the hyperts DI extension (the extension entry `./extension`).
// Core runs it for each source file when `di: { extensions: { hyperts: {} } }` is enabled in golem.yaml.
// It emits `describeClass(...)` metadata for DI target classes, promotes `import type` class bindings
// used as constructor tokens, rewrites `bind<T>(Impl)` to `bindId(typeIdFor(...), Impl)`, and reports
// compile-time diagnostics RUNDI1001–RUNDI1005.
import type * as ts from '@exprtlabs/golem/internal/ts';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import type {
  GolemDiagnostic,
  GolemExtension,
  RewriteParticipantInput,
  RewriteParticipantResult,
} from '@exprtlabs/golem/generator-api';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import {
  assertNever,
  CODE_ANONYMOUS_CLASS,
  CODE_INVALID_BIND_TYPE,
  CODE_LIFECYCLE_WITHOUT_IMPLEMENTS,
  CODE_MODULE_CTOR_PARAMS,
  CODE_PROPERTY_INJECT,
  DI_INTERNAL_MODULE,
  DI_RUNTIME_MODULE,
  findDiDecorator,
  findExplicitConstructor,
  hasAbstractModifier,
  hasBlockBody,
  hasDeclareModifier,
  hasStaticModifier,
  isDiBindCall,
  isDiDescribeClassCall,
  matchLifecycleMethod,
  staticMethodName,
  type DiScope,
  type LifecycleMethodName,
} from './di-symbols.js';
import {
  collectClassHierarchy,
  ImportTypePromoter,
  resolveBindTypeArgument,
  resolveParameterToken,
  type ParamToken,
  type ProvidedToken,
} from './di-types.js';

function insertion(at: number, text: string): RewriteEdit {
  return { start: at, end: at, expect: '', text };
}

/** Whether `container` (a SourceFile or Block) already has a manual `describeClass(className, ...)` call from a DI package. */
function hasManualDescribeClassCall(scope: DiScope, container: ts.Node, className: string): boolean {
  const { ts } = scope;
  const statements = ts.isSourceFile(container)
    ? container.statements
    : ts.isBlock(container) || ts.isModuleBlock(container)
      ? container.statements
      : undefined;
  if (statements === undefined) return false;

  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (call.arguments.length < 1) continue;
    if (!isDiDescribeClassCall(scope, call.expression)) continue;
    const firstArg = call.arguments[0];
    if (ts.isIdentifier(firstArg) && firstArg.text === className) {
      return true;
    }
  }
  return false;
}

/** Formats one resolved `ParamToken` into emitted TypeScript source and registers required helper imports. */
function emitParamToken(scope: DiScope, param: ts.ParameterDeclaration, token: ParamToken): string {
  switch (token.kind) {
    case 'undefined':
      return 'undefined';
    case 'class-value':
      return token.expression;
    case 'type-id':
      scope.core.importName(param, 'typeIdFor', DI_INTERNAL_MODULE);
      return token.baseClassExpression !== undefined
        ? `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)}, ${token.baseClassExpression})`
        : `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)})`;
    default:
      return assertNever(token);
  }
}

/** Formats one `ProvidedToken` into emitted TypeScript source and registers required helper imports. */
function emitProvidedToken(scope: DiScope, cls: ts.ClassDeclaration, token: ProvidedToken): string {
  switch (token.kind) {
    case 'lifecycle':
      scope.core.importName(cls, token.hookName, DI_RUNTIME_MODULE);
      return `${REWRITE_IMPORT_PREFIX}${token.hookName}`;
    case 'type-id':
      scope.core.importName(cls, 'typeIdFor', DI_INTERNAL_MODULE);
      return `${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(token.key)})`;
    default:
      return assertNever(token);
  }
}

/** Emits a compiled `factory` expression for a non-abstract class with `paramCount` effective constructor parameters. */
function emitFactory(scope: DiScope, cls: ts.ClassDeclaration, className: string, paramCount: number): string {
  if (paramCount === 0) {
    return `() => new ${className}()`;
  }
  scope.core.importName(cls, 'diArg', DI_INTERNAL_MODULE);
  const args: string[] = [];
  for (let index = 0; index < paramCount; index += 1) {
    args.push(`${REWRITE_IMPORT_PREFIX}diArg(a, ${index})`);
  }
  return `(a) => new ${className}(${args.join(', ')})`;
}

function rewriteFile(input: RewriteParticipantInput): RewriteParticipantResult {
  const { ts, checker, file, root, core } = input;
  const scope: DiScope = { ts, checker, core, root, file };
  const edits: RewriteEdit[] = [];
  const diagnostics: GolemDiagnostic[] = [];
  const promoter = new ImportTypePromoter(scope);

  // Top-level describeClass statements are batched right after the last top-level class declaration
  // so mutually-referencing classes in the same file are initialized before any describeClass runs.
  let lastTopLevelClassEnd: number | undefined;
  for (const statement of file.statements) {
    if (ts.isClassDeclaration(statement)) {
      lastTopLevelClassEnd = statement.end;
    }
  }
  const topLevelDescriptions: string[] = [];

  const visitClass = (cls: ts.ClassDeclaration): void => {
    if (hasDeclareModifier(ts, cls)) return;

    // RUNDI1002: property `@Inject(...)` is refused by `@hyperts/di`.
    for (const member of cls.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      const injectDecorator = findDiDecorator(scope, member, 'Inject');
      if (injectDecorator !== undefined) {
        diagnostics.push(
          core.locate(
            injectDecorator,
            CODE_PROPERTY_INJECT,
            `Property injection via @Inject() on "${member.name.getText(file)}" is not supported by @hyperts/di. Inject dependencies through the constructor instead.`,
            GolemDiagnosticSeverity.Error,
          ),
        );
      }
    }

    const className = cls.name?.text;
    const displayName = className ?? '<anonymous>';
    const ownCtor = findExplicitConstructor(ts, cls);

    // RUNDI1003: `@Module` class cannot declare constructor parameters.
    if (findDiDecorator(scope, cls, 'Module') !== undefined && ownCtor !== undefined && ownCtor.parameters.length > 0) {
      diagnostics.push(
        core.locate(
          ownCtor,
          CODE_MODULE_CTOR_PARAMS,
          `@Module() class "${displayName}" cannot declare constructor parameters.`,
          GolemDiagnosticSeverity.Error,
        ),
      );
    }

    if (className !== undefined && hasManualDescribeClassCall(scope, cls.parent, className)) return;

    const hierarchy = collectClassHierarchy(scope, cls);
    if (!hierarchy.isDiTarget) return;

    // Collect lifecycle hook methods declared directly on `cls` and validate RUNDI1001.
    const declaredHooks: LifecycleMethodName[] = [];
    const seenHooks = new Set<LifecycleMethodName>();
    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member) || !hasBlockBody(ts, member) || hasStaticModifier(ts, member)) continue;
      const methodName = staticMethodName(ts, member);
      if (methodName === undefined) continue;
      const lifecycle = matchLifecycleMethod(methodName);
      if (lifecycle === undefined) continue;

      if (!hierarchy.lifecycleInterfaces.has(lifecycle.interfaceName)) {
        diagnostics.push(
          core.locate(
            member,
            CODE_LIFECYCLE_WITHOUT_IMPLEMENTS,
            `Class "${displayName}" declares lifecycle hook "${lifecycle.methodName}()" without implementing "${lifecycle.interfaceName}". Add "implements ${lifecycle.interfaceName}" to "${displayName}" or a base class.`,
            GolemDiagnosticSeverity.Error,
          ),
        );
      }

      if (!seenHooks.has(lifecycle.methodName)) {
        seenHooks.add(lifecycle.methodName);
        declaredHooks.push(lifecycle.methodName);
      }
    }

    if (className === undefined) {
      diagnostics.push(
        core.locate(
          cls,
          CODE_ANONYMOUS_CLASS,
          'Anonymous export default class cannot be registered with describeClass. Give the class a name (e.g. export default class MyService).',
          GolemDiagnosticSeverity.Error,
        ),
      );
      return;
    }

    const fields: string[] = [];

    // Omit `params` when `cls` declares no constructor of its own so `@hyperts/di` inherits base class params.
    if (ownCtor !== undefined) {
      const renderedParams = ownCtor.parameters.map((param) =>
        emitParamToken(scope, param, resolveParameterToken(scope, param, promoter)),
      );
      fields.push(`params: [${renderedParams.join(', ')}]`);
    }

    if (hierarchy.provides.length > 0) {
      const renderedProvides = hierarchy.provides.map((token) => emitProvidedToken(scope, cls, token));
      fields.push(`provides: [${renderedProvides.join(', ')}]`);
    }

    fields.push(`hooks: [${declaredHooks.map((hook) => JSON.stringify(hook)).join(', ')}]`);

    if (!hasAbstractModifier(ts, cls)) {
      fields.push(`factory: ${emitFactory(scope, cls, className, hierarchy.effectiveConstructorParamCount)}`);
    }

    core.importName(cls, 'describeClass', DI_RUNTIME_MODULE);
    const statement = `${REWRITE_IMPORT_PREFIX}describeClass(${className}, { ${fields.join(', ')} });`;

    if (cls.parent === file && lastTopLevelClassEnd !== undefined) {
      topLevelDescriptions.push(statement);
    } else {
      edits.push(insertion(cls.end, `\n${statement}`));
    }
  };

  const visitBindCall = (call: ts.CallExpression): void => {
    if (!isDiBindCall(scope, call)) return;

    const resolved = resolveBindTypeArgument(scope, call);
    switch (resolved.kind) {
      case 'invalid':
        diagnostics.push(core.locate(call, CODE_INVALID_BIND_TYPE, resolved.reason, GolemDiagnosticSeverity.Error));
        return;
      case 'valid': {
        if (call.arguments.length !== 1) return;
        const implArg = call.arguments[0];
        core.importName(call, 'bindId', DI_INTERNAL_MODULE);
        core.importName(call, 'typeIdFor', DI_INTERNAL_MODULE);
        const start = call.getStart(file);
        const argStart = implArg.getStart(file);
        edits.push({
          start,
          end: argStart,
          expect: file.text.slice(start, argStart),
          text: `${REWRITE_IMPORT_PREFIX}bindId(${REWRITE_IMPORT_PREFIX}typeIdFor(${JSON.stringify(resolved.key)}), `,
        });
        return;
      }
      default:
        assertNever(resolved);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      visitClass(node);
    } else if (ts.isCallExpression(node)) {
      visitBindCall(node);
    }
    ts.forEachChild(node, (child) => {
      visit(child);
      return undefined;
    });
  };

  visit(file);

  if (topLevelDescriptions.length > 0 && lastTopLevelClassEnd !== undefined) {
    edits.push(insertion(lastTopLevelClassEnd, `\n${topLevelDescriptions.join('\n')}`));
  }

  edits.push(...promoter.toEdits());

  return { edits, diagnostics };
}

export const extension: GolemExtension = { rewrite: rewriteFile };
