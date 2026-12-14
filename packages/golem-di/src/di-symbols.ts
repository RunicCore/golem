// Closed symbol tables, decorator recognition, and modifier/member helpers for @exprtlabs/golem-di.
import type * as ts from '@exprtlabs/golem/internal/ts';
import type { RewriteCore } from '@exprtlabs/golem/generator-api';
import { decoratorIdentity, decoratorPackageOf, resolvedSymbolAt } from '@exprtlabs/golem/internal/type-analysis';

export type TypeScript = typeof ts;

/** Shared per-file analysis context passed through all helpers. */
export interface DiScope {
  readonly ts: TypeScript;
  readonly checker: ts.TypeChecker;
  readonly core: RewriteCore;
  readonly root: string;
  readonly file: ts.SourceFile;
}

const DI_PACKAGES: readonly string[] = ['@hyperts/di', '@runic/core'];
export const DI_RUNTIME_MODULE = '@hyperts/di';
export const DI_INTERNAL_MODULE = '@hyperts/di/internal';

type TargetClassDecoratorName = 'Injectable' | 'Controller' | 'Module';

const TARGET_CLASS_DECORATORS: ReadonlySet<string> = new Set<TargetClassDecoratorName>([
  'Injectable',
  'Controller',
  'Module',
]);

export type LifecycleInterfaceName =
  | 'OnModuleInit'
  | 'OnApplicationBootstrap'
  | 'OnModuleDestroy'
  | 'BeforeApplicationShutdown'
  | 'OnApplicationShutdown';

export type LifecycleMethodName =
  | 'onModuleInit'
  | 'onApplicationBootstrap'
  | 'onModuleDestroy'
  | 'beforeApplicationShutdown'
  | 'onApplicationShutdown';

export interface LifecycleHookEntry {
  readonly interfaceName: LifecycleInterfaceName;
  readonly methodName: LifecycleMethodName;
}

const LIFECYCLE_HOOKS: readonly LifecycleHookEntry[] = [
  { interfaceName: 'OnModuleInit', methodName: 'onModuleInit' },
  { interfaceName: 'OnApplicationBootstrap', methodName: 'onApplicationBootstrap' },
  { interfaceName: 'OnModuleDestroy', methodName: 'onModuleDestroy' },
  { interfaceName: 'BeforeApplicationShutdown', methodName: 'beforeApplicationShutdown' },
  { interfaceName: 'OnApplicationShutdown', methodName: 'onApplicationShutdown' },
];

const LIFECYCLE_BY_INTERFACE: ReadonlyMap<string, LifecycleHookEntry> = new Map(
  LIFECYCLE_HOOKS.map((entry) => [entry.interfaceName, entry]),
);

const LIFECYCLE_BY_METHOD: ReadonlyMap<string, LifecycleHookEntry> = new Map(
  LIFECYCLE_HOOKS.map((entry) => [entry.methodName, entry]),
);

/** Diagnostic codes emitted by @exprtlabs/golem-di. */
export const CODE_LIFECYCLE_WITHOUT_IMPLEMENTS = 'RUNDI1001';
export const CODE_PROPERTY_INJECT = 'RUNDI1002';
export const CODE_MODULE_CTOR_PARAMS = 'RUNDI1003';
export const CODE_INVALID_BIND_TYPE = 'RUNDI1004';

export function assertNever(value: never): never {
  throw new Error(`Unexpected value in exhaustive switch: ${String(value)}`);
}

/** Matches a recognized DI decorator on `node` by exact resolved name and package. */
export function findDiDecorator(scope: DiScope, node: ts.Node, targetName: string): ts.Decorator | undefined {
  for (const decorator of scope.ts.getDecorators(node) ?? []) {
    const { name, packageName } = decoratorIdentity(scope.checker, decorator, DI_PACKAGES);
    if (packageName !== undefined && name === targetName) return decorator;
  }
  return undefined;
}

/** Whether `node` carries `@Injectable`, `@Controller`, or `@Module` from a recognized DI package. */
export function hasTargetClassDecorator(scope: DiScope, node: ts.Node): boolean {
  for (const decorator of scope.ts.getDecorators(node) ?? []) {
    const { name, packageName } = decoratorIdentity(scope.checker, decorator, DI_PACKAGES);
    if (packageName !== undefined && name !== undefined && TARGET_CLASS_DECORATORS.has(name)) {
      return true;
    }
  }
  return false;
}

/** Whether `call` invokes `bind` exported by a recognized DI package. */
export function isDiBindCall(scope: DiScope, call: ts.CallExpression): boolean {
  let callee: ts.Expression = call.expression;
  while (scope.ts.isParenthesizedExpression(callee)) callee = callee.expression;
  const symbol = resolvedSymbolAt(scope.checker, callee);
  if (symbol?.getName() !== 'bind') return false;
  return decoratorPackageOf(scope.checker, callee, DI_PACKAGES) !== undefined;
}

/** Matches a lifecycle interface symbol (`OnModuleInit`, etc.). */
export function matchLifecycleInterface(ts: TypeScript, symbol: ts.Symbol): LifecycleHookEntry | undefined {
  const entry = LIFECYCLE_BY_INTERFACE.get(symbol.getName());
  if (entry === undefined) return undefined;
  const isInterfaceOrAlias = (symbol.declarations ?? []).some(
    (declaration) => ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration),
  );
  return isInterfaceOrAlias ? entry : undefined;
}

/** Matches a lifecycle method name (`onModuleInit`, etc.). */
export function matchLifecycleMethod(name: string): LifecycleHookEntry | undefined {
  return LIFECYCLE_BY_METHOD.get(name);
}

/** Whether a declaration carries the `declare` modifier. */
export function hasDeclareModifier(ts: TypeScript, node: ts.Node): boolean {
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
}

/** Whether a class declaration carries the `abstract` modifier. */
export function hasAbstractModifier(ts: TypeScript, cls: ts.ClassDeclaration): boolean {
  const sourceFile = cls.getSourceFile();
  return (ts.getModifiers(cls) ?? []).some((modifier) => modifier.getText(sourceFile) === 'abstract');
}

/** Whether a class member carries the `static` modifier. */
export function hasStaticModifier(ts: TypeScript, member: ts.Node): boolean {
  return (ts.getModifiers(member) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
}

/** Whether a constructor or method node has a block body (distinguishing implementations from overload signatures). */
export function hasBlockBody(ts: TypeScript, node: ts.Node): boolean {
  return ts.forEachChild(node, (child) => (ts.isBlock(child) ? true : undefined)) === true;
}

/** Returns the explicit constructor implementation directly declared on `cls`, if any. */
export function findExplicitConstructor(ts: TypeScript, cls: ts.ClassDeclaration): ts.ConstructorDeclaration | undefined {
  for (const member of cls.members) {
    if (ts.isConstructorDeclaration(member) && hasBlockBody(ts, member)) {
      return member;
    }
  }
  return undefined;
}

/** Static string name of a method declaration, or undefined for computed/numeric names. */
export function staticMethodName(ts: TypeScript, method: ts.MethodDeclaration): string | undefined {
  if (ts.isIdentifier(method.name) || ts.isStringLiteralLike(method.name)) {
    return method.name.text;
  }
  return undefined;
}
