import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { resolveProfile, type PlanContext } from '@exprtlabs/golem/generator-api';
import { createProjectProgram } from '@exprtlabs/golem/internal/type-analysis';
import { applyRewrites } from '#golem/rewrite';
import type { LoadedParticipant } from '#golem/rewrite-participant';
import { RewriteScanner, type FileScanResult } from '#golem/rewrite-scan';
import { plan } from '#di/plan';
import { extension } from '#di/rewrite-participant';
import { createModelProject } from '../model-project.js';

const HYPERTS_DI_INDEX_DTS = `export function Injectable(): ClassDecorator;
export function Controller(prefix?: string): ClassDecorator;
export function Module(metadata?: Record<string, unknown>): ClassDecorator;
export function Inject(token: unknown): ParameterDecorator & PropertyDecorator;
export function Optional(): ParameterDecorator;
export function bind<T>(impl: new (...args: never[]) => T): unknown;
export function describeClass(target: Function, meta: Record<string, unknown>): void;
export interface OnModuleInit { onModuleInit(): void | Promise<void>; }
export interface OnApplicationBootstrap { onApplicationBootstrap(): void | Promise<void>; }
export interface OnModuleDestroy { onModuleDestroy(): void | Promise<void>; }
export interface BeforeApplicationShutdown { beforeApplicationShutdown(signal?: string): void | Promise<void>; }
export interface OnApplicationShutdown { onApplicationShutdown(signal?: string): void | Promise<void>; }
`;

const HYPERTS_DI_INTERNAL_DTS = `export function typeIdFor(key: string, baseClass?: Function): symbol;
export function bindId(id: symbol, impl: Function): unknown;
export function diArg(args: readonly unknown[], index: number): unknown;
`;

function diParticipant(): LoadedParticipant {
  assert.ok(extension.rewrite !== undefined, 'extension.rewrite must be defined');
  return {
    extension: {
      package: '@exprtlabs/golem-di',
      block: 'di',
      name: 'hyperts',
      entry: 'packages/golem-di/dist/rewrite-participant.js',
      options: {},
    },
    participant: extension.rewrite,
  };
}

function writeFile(root: string, relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Creates a temporary TS project with `@hyperts/di` and `@runic/core` ambient stubs installed. */
function diProject(t: TestContext, files: Readonly<Record<string, string>>): string {
  const { root } = createModelProject(t, {
    prefix: 'golem-di-',
    linkTypescript: true,
    compilerOptions: {
      experimentalDecorators: true,
      verbatimModuleSyntax: true,
    },
  });

  writeFile(root, 'node_modules/@hyperts/di/package.json', JSON.stringify({
    name: '@hyperts/di',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './index.d.ts' },
      './internal': { types: './internal.d.ts' },
    },
  }));
  writeFile(root, 'node_modules/@hyperts/di/index.d.ts', HYPERTS_DI_INDEX_DTS);
  writeFile(root, 'node_modules/@hyperts/di/internal.d.ts', HYPERTS_DI_INTERNAL_DTS);

  writeFile(root, 'node_modules/@runic/core/package.json', JSON.stringify({
    name: '@runic/core',
    version: '1.0.0',
    type: 'module',
    exports: {
      '.': { types: './index.d.ts' },
      './di': { types: './di.d.ts' },
    },
  }));
  writeFile(root, 'node_modules/@runic/core/index.d.ts', "export * from '@hyperts/di';\n");
  writeFile(root, 'node_modules/@runic/core/di.d.ts', "export * from '@hyperts/di';\n");

  for (const [relativePath, content] of Object.entries(files)) {
    writeFile(root, `src/${relativePath}`, content);
  }
  return root;
}

type ProgramScan = ReturnType<RewriteScanner['scanProgram']>;

function scanDi(root: string): ProgramScan {
  const info = createProjectProgram(root, undefined, undefined, path.join(root, 'tsconfig.json'));
  using program = info.program;
  return new RewriteScanner({
    root,
    program,
    checker: program.getTypeChecker(),
    participants: [diParticipant()],
    codecKeysFile: path.join(root, '.golem/codec-keys.json'),
  }).scanProgram();
}

function scanned(result: ProgramScan, relativeInSrc: string): FileScanResult {
  const entry = result.files.get(`src/${relativeInSrc}`);
  assert.ok(entry !== undefined, `expected src/${relativeInSrc} to be rewritten`);
  return entry;
}

function rewritten(root: string, result: ProgramScan, relativeInSrc: string): string {
  const source = fs.readFileSync(path.join(root, 'src', relativeInSrc), 'utf8');
  return applyRewrites(source, scanned(result, relativeInSrc)).code;
}

test('2-hop and 3-hop superclass inheritance propagates DI target, lifecycle provides, omitted params, and ancestor factory arity', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class Repo {}\n',
    'base.ts': `import { Injectable, type OnModuleInit, type OnModuleDestroy } from '@hyperts/di';
import { Repo } from './repo.js';

@Injectable()
export abstract class BaseService implements OnModuleInit, OnModuleDestroy {
  constructor(protected readonly repo: Repo) {}
  onModuleInit(): void {}
  onModuleDestroy(): void {}
}
`,
    'child.ts': `import { BaseService } from './base.js';

export class ChildService extends BaseService {}
`,
    'grandchild.ts': `import { ChildService } from './child.js';

export class GrandChildService extends ChildService {
  onModuleInit(): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  // Abstract base omits factory, keeps params, provides both lifecycle hooks, declares both hooks.
  const baseCode = rewritten(root, result, 'base.ts');
  assert.ok(baseCode.includes('__golem_describeClass(BaseService, { params: [Repo], provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: ["onModuleInit", "onModuleDestroy"] });'), baseCode);
  assert.ok(!baseCode.includes('factory:'), `abstract BaseService must not emit factory:\n${baseCode}`);

  // 2-hop ChildService omits params (inherits from BaseService), gets provides and factory with arity 1.
  const childCode = rewritten(root, result, 'child.ts');
  assert.ok(childCode.includes('__golem_describeClass(ChildService, { provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: [], factory: (a) => new ChildService(__golem_diArg(a, 0)) });'), childCode);
  assert.ok(!childCode.includes('params:'), `ChildService without own ctor must omit params:\n${childCode}`);

  // 3-hop GrandChildService omits params, inherits OnModuleInit (so no RUNDI1001), declares hook, gets factory with arity 1.
  const grandCode = rewritten(root, result, 'grandchild.ts');
  assert.ok(grandCode.includes('__golem_describeClass(GrandChildService, { provides: [__golem_OnModuleInit, __golem_OnModuleDestroy], hooks: ["onModuleInit"], factory: (a) => new GrandChildService(__golem_diArg(a, 0)) });'), grandCode);
  assert.ok(!grandCode.includes('params:'), `GrandChildService without own ctor must omit params:\n${grandCode}`);

  // Cross-file base classes are recorded as rewrite dependencies.
  const grandDeps = scanned(result, 'grandchild.ts').dependencies;
  assert.ok(grandDeps.includes('src/child.ts'), `expected src/child.ts in deps: ${grandDeps.join(', ')}`);
  assert.ok(grandDeps.includes('src/base.ts'), `expected src/base.ts in deps: ${grandDeps.join(', ')}`);
});

test('constructor params resolve class tokens, promote import type, handle @Inject, @Optional, interfaces, generics, and primitives', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class UserRepo {}\nexport interface IUnused {}\n',
    'helper.ts': 'export class Helper {}\n',
    'clock.ts': 'export interface IClock { now(): number; }\n',
    'user.ts': 'export class User {}\n',
    'cache.ts': 'export class Cache<T> { get(): T | undefined { return undefined; } }\n',
    'service.ts': `import { Injectable, Inject, Optional } from '@hyperts/di';
import type { UserRepo, IUnused } from './repo.js';
import { type Helper } from './helper.js';
import type { IClock } from './clock.js';
import type { User } from './user.js';
import type { Cache } from './cache.js';

export const PORT = Symbol('PORT');

@Injectable()
export class OrderService {
  constructor(
    private readonly repo: UserRepo,
    private readonly helper: Helper,
    @Inject(PORT) private readonly port: number,
    @Optional() private readonly clock?: IClock,
    private readonly cache: Cache<User>,
    private readonly tag: string,
    private readonly extra: Map<string, number>,
  ) {}
  touch(_unused?: IUnused): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'service.ts');

  // `import type { UserRepo, IUnused }` promotes UserRepo while keeping `type IUnused`.
  assert.ok(code.includes("import { UserRepo, type IUnused } from './repo.js';"), code);
  // `import { type Helper }` removes `type`.
  assert.ok(code.includes("import { Helper } from './helper.js';"), code);
  // `import type { Cache }` is promoted because Cache is passed as BaseClassExpr to typeIdFor.
  assert.ok(code.includes("import { Cache } from './cache.js';"), code);

  assert.ok(
    code.includes(
      '__golem_describeClass(OrderService, { params: [UserRepo, Helper, undefined, __golem_typeIdFor("src/clock.ts:IClock"), __golem_typeIdFor("src/cache.ts:Cache<src/user.ts:User>", Cache), undefined, undefined], hooks: [], factory: (a) => new OrderService(__golem_diArg(a, 0), __golem_diArg(a, 1), __golem_diArg(a, 2), __golem_diArg(a, 3), __golem_diArg(a, 4), __golem_diArg(a, 5), __golem_diArg(a, 6)) });',
    ),
    code,
  );
});

test('function-local mixin class inserts describeClass inside the function block right after the class', (t) => {
  const root = diProject(t, {
    'verifier.ts': 'export class JwtVerifier {}\n',
    'guard.ts': `import { Injectable } from '@runic/core/di';
import { JwtVerifier } from './verifier.js';

export function createJWTGuard(audience: string) {
  @Injectable()
  class DynGuard {
    readonly audience = audience;
    constructor(private readonly verifier: JwtVerifier) {}
  }
  return DynGuard;
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'guard.ts');
  const describeStmt = '__golem_describeClass(DynGuard, { params: [JwtVerifier], hooks: [], factory: (a) => new DynGuard(__golem_diArg(a, 0)) });';
  const describeIdx = code.indexOf(describeStmt);
  const returnIdx = code.indexOf('return DynGuard;');
  assert.ok(describeIdx !== -1, `missing describeClass for DynGuard:\n${code}`);
  assert.ok(returnIdx !== -1, `missing return statement:\n${code}`);
  assert.ok(describeIdx < returnIdx, `describeClass must appear before return DynGuard:\n${code}`);
});

test('bind<IClock>(FixedClock) rewrites to __golem_bindId(__golem_typeIdFor(...), FixedClock)', (t) => {
  const root = diProject(t, {
    'clock.ts': 'export interface IClock { now(): number; }\nexport class FixedClock implements IClock { now(): number { return 0; } }\n',
    'providers.ts': `import { bind } from '@hyperts/di';
import { FixedClock, type IClock } from './clock.js';

export const clockProvider = bind<IClock>(FixedClock);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);

  const code = rewritten(root, result, 'providers.ts');
  assert.ok(code.includes("import { bindId as __golem_bindId, typeIdFor as __golem_typeIdFor } from '@hyperts/di/internal';"), code);
  assert.ok(code.includes('export const clockProvider = __golem_bindId(__golem_typeIdFor("src/clock.ts:IClock"), FixedClock);'), code);
});

test('diagnostics RUNDI1001 through RUNDI1004 report compile-time errors', (t) => {
  const root = diProject(t, {
    'diags.ts': `import { Injectable, Inject, Module, bind } from '@hyperts/di';

const TOKEN = Symbol('TOKEN');

@Injectable()
export class MissingImplements {
  onModuleInit(): void {}
}

@Injectable()
export class PropertyInject {
  @Inject(TOKEN)
  dep!: unknown;
}

@Module({})
export class BadModule {
  constructor(readonly x: string) {}
}

class Impl { a = 1; }
export const badBindLiteral = bind<{ a: number }>(Impl);
export const badBindPrimitive = bind<string>(Impl as unknown as new () => string);
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1001', 'RUNDI1002', 'RUNDI1003', 'RUNDI1004', 'RUNDI1004']);
  for (const diag of result.diagnostics) {
    assert.equal(diag.severity, 'error');
    assert.equal(diag.file, 'src/diags.ts');
  }
});

test('plan.declare accepts valid di block configs and rejects unknown keys', () => {
  const baseContext = (block: unknown): PlanContext => ({
    configFile: '/tmp/golem.yaml',
    directory: '/tmp',
    tsconfig: '/tmp/tsconfig.json',
    profile: resolveProfile({ validation: false }),
    block,
  });

  assert.deepEqual(plan.declare(baseContext({})), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: {} })), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: { hyperts: {} } })), []);
  assert.deepEqual(plan.declare(baseContext({ extensions: { hyperts: null } })), []);

  assert.throws(() => plan.declare(baseContext('invalid')), /di must be an object/);
  assert.throws(() => plan.declare(baseContext({ unknownKey: true })), /Unknown di key: unknownKey/);
  assert.throws(() => plan.declare(baseContext({ extensions: { other: {} } })), /Unknown di\.extensions key: other/);
  assert.throws(() => plan.declare(baseContext({ extensions: { hyperts: { strict: true } } })), /Unknown di\.extensions\.hyperts key: strict/);
});

test('constructor overload signatures use the implementation constructor for params and factory arity', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class Repo {}\nexport class Logger {}\n',
    'overloaded.ts': `import { Injectable } from '@hyperts/di';
import { Repo, Logger } from './repo.js';

@Injectable()
export class OverloadedService {
  constructor(repo: Repo);
  constructor(repo: Repo, logger: Logger);
  constructor(private readonly repo: Repo, private readonly logger?: Logger) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'overloaded.ts');
  assert.ok(
    code.includes('__golem_describeClass(OverloadedService, { params: [Repo, Logger], hooks: [], factory: (a) => new OverloadedService(__golem_diArg(a, 0), __golem_diArg(a, 1)) });'),
    code,
  );
});

test('implements on a type alias (export type IClock = { now(): number }) emits provides typeIdFor', (t) => {
  const root = diProject(t, {
    'clock.ts': `import { Injectable } from '@hyperts/di';

export type IClock = { now(): number };

@Injectable()
export class FixedClock implements IClock {
  now(): number { return 0; }
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'clock.ts');
  assert.ok(
    code.includes('__golem_describeClass(FixedClock, { provides: [__golem_typeIdFor("src/clock.ts:IClock")], hooks: [], factory: () => new FixedClock() });'),
    code,
  );
});

test('type alias ClockAlias = IClock resolves to the exact same typeIdFor key in bind<ClockAlias> and constructor(c: ClockAlias)', (t) => {
  const root = diProject(t, {
    'clock.ts': `export interface IClock { now(): number; }
export type ClockAlias = IClock;
export class FixedClock implements IClock { now(): number { return 0; } }
`,
    'usage.ts': `import { Injectable, bind } from '@hyperts/di';
import { FixedClock, type ClockAlias } from './clock.js';

export const provider = bind<ClockAlias>(FixedClock);

@Injectable()
export class Consumer {
  constructor(private readonly clock: ClockAlias) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'usage.ts');
  assert.ok(code.includes('export const provider = __golem_bindId(__golem_typeIdFor("src/clock.ts:IClock"), FixedClock);'), code);
  assert.ok(code.includes('__golem_describeClass(Consumer, { params: [__golem_typeIdFor("src/clock.ts:IClock")], hooks: [], factory: (a) => new Consumer(__golem_diArg(a, 0)) });'), code);
});

test('local OnModuleInit and @nestjs/common OnModuleInit do not trigger describeClass injection', (t) => {
  const root = diProject(t, {
    'local.ts': `interface OnModuleInit { onModuleInit(): void; }

export class LocalOnly implements OnModuleInit {
  onModuleInit(): void {}
}
`,
    'nest.ts': `import type { OnModuleInit } from '@nestjs/common';

export class NestOnly implements OnModuleInit {
  onModuleInit(): void {}
}
`,
  });

  writeFile(root, 'node_modules/@nestjs/common/package.json', JSON.stringify({
    name: '@nestjs/common',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { types: './index.d.ts' } },
  }));
  writeFile(root, 'node_modules/@nestjs/common/index.d.ts', 'export interface OnModuleInit { onModuleInit(): void; }\n');

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.files.get('src/local.ts'), undefined, 'local OnModuleInit must not trigger describeClass');
  assert.equal(result.files.get('src/nest.ts'), undefined, '@nestjs/common OnModuleInit must not trigger describeClass');
});

test('shadowed local function bind<T>(x) is not rewritten to bindId', (t) => {
  const root = diProject(t, {
    'shadow.ts': `interface IClock { now(): number; }
function bind<T>(x: unknown): T | unknown { return x; }
class FixedClock implements IClock { now(): number { return 0; } }

export const local = bind<IClock>(FixedClock);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.files.get('src/shadow.ts'), undefined, 'local bind must not be rewritten');
});

test('circular interface hierarchy terminates cleanly without infinite recursion', (t) => {
  const root = diProject(t, {
    'cycle.ts': `import { Injectable } from '@hyperts/di';

export interface IA extends IB { a(): void; }
export interface IB extends IA { b(): void; }

@Injectable()
export class CycleImpl implements IA {
  a(): void {}
  b(): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'cycle.ts');
  assert.ok(code.includes('__golem_describeClass(CycleImpl,'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/cycle.ts:IA")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/cycle.ts:IB")'), code);
});

test('anonymous @Injectable() export default class reports RUNDI1001 and RUNDI1005 without crashing', (t) => {
  const root = diProject(t, {
    'anon.ts': `import { Injectable } from '@hyperts/di';

@Injectable()
export default class {
  onModuleInit(): void {}
}
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1001', 'RUNDI1005']);
  assert.equal(result.files.get('src/anon.ts'), undefined, 'anonymous class must not emit broken describeClass');
});

test('inherited constructor arity from .d.ts base class emits matching factory arity', (t) => {
  const root = diProject(t, {
    'ambient-base.d.ts': `export declare class AmbientBase {
  constructor(a: string, b: number);
}
`,
    'sub.ts': `import { Injectable } from '@hyperts/di';
import { AmbientBase } from './ambient-base.js';

@Injectable()
export class SubFromAmbient extends AmbientBase {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'sub.ts');
  assert.ok(
    code.includes('__golem_describeClass(SubFromAmbient, { hooks: [], factory: (a) => new SubFromAmbient(__golem_diArg(a, 0), __golem_diArg(a, 1)) });'),
    code,
  );
});

test('top-level describeClass emits before bootstrap statements while preserving mutual class ordering', (t) => {
  const root = diProject(t, {
    'bootstrap.ts': `import { Injectable, Module } from '@hyperts/di';

function createContainer(mod: unknown): unknown { return mod; }

@Injectable()
export class ServiceA {
  constructor(readonly b: ServiceB) {}
}

@Injectable()
export class ServiceB {}

@Module({})
export class AppModule {}

export const container = createContainer(AppModule);

export class HelperError extends Error {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'bootstrap.ts');

  const classBIdx = code.indexOf('export class ServiceB {}');
  const descAIdx = code.indexOf('__golem_describeClass(ServiceA,');
  const descModIdx = code.indexOf('__golem_describeClass(AppModule,');
  const containerIdx = code.indexOf('export const container = createContainer(AppModule);');
  const helperIdx = code.indexOf('export class HelperError extends Error {}');

  assert.ok(classBIdx !== -1 && descAIdx !== -1 && descModIdx !== -1 && containerIdx !== -1 && helperIdx !== -1, code);
  assert.ok(classBIdx < descAIdx, `ServiceA describeClass must follow ServiceB:\n${code}`);
  assert.ok(descModIdx < containerIdx, `AppModule describeClass must precede createContainer(AppModule):\n${code}`);
  assert.ok(containerIdx < helperIdx, `HelperError remains after bootstrap:\n${code}`);
});

test('import type without space, export type barrel, and concrete class alias resolve to runtime class values', (t) => {
  const root = diProject(t, {
    'repo.ts': 'export class UserRepo {}\nexport interface IUnused {}\nexport class BarrelRepo {}\nexport type RepoAlias = UserRepo;\n',
    'barrel.ts': "export type { BarrelRepo } from './repo.js';\n",
    'consumer.ts': `import { Injectable } from '@hyperts/di';
import type{ UserRepo, IUnused } from './repo.js';
import type { BarrelRepo } from './barrel.js';
import type { RepoAlias } from './repo.js';

@Injectable()
export class Consumer {
  constructor(
    readonly direct: UserRepo,
    readonly viaBarrel: BarrelRepo,
    readonly viaAlias: RepoAlias,
  ) {}
  touch(_u?: IUnused): void {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'consumer.ts');

  assert.ok(code.includes("import { UserRepo, type IUnused } from './repo.js';"), code);
  assert.ok(code.includes("import type { BarrelRepo } from './barrel.js';"), `export type barrel must not be promoted:\n${code}`);
  assert.ok(code.includes('params: [UserRepo, __golem_BarrelRepo, __golem_UserRepo]'), code);
});

test('generic interface alias type UserRepo = IRepo<User> matches across bind, implements, and constructor', (t) => {
  const root = diProject(t, {
    'repo.ts': `export class User {}
export interface IRepo<T> { find(): T; }
export type UserRepo = IRepo<User>;
`,
    'impl.ts': `import { Injectable, bind } from '@hyperts/di';
import { User, type IRepo, type UserRepo } from './repo.js';

@Injectable()
export class PgUserRepo implements UserRepo {
  find(): User { return new User(); }
}

export const p1 = bind<UserRepo>(PgUserRepo);
export const p2 = bind<IRepo<User>>(PgUserRepo);

@Injectable()
export class UserService {
  constructor(readonly repo: UserRepo) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'impl.ts');
  const key = 'src/repo.ts:IRepo<src/repo.ts:User>';
  assert.ok(code.includes(`provides: [__golem_typeIdFor("${key}")]`), code);
  assert.ok(code.includes(`export const p1 = __golem_bindId(__golem_typeIdFor("${key}"), PgUserRepo);`), code);
  assert.ok(code.includes(`export const p2 = __golem_bindId(__golem_typeIdFor("${key}"), PgUserRepo);`), code);
  assert.ok(code.includes(`params: [__golem_typeIdFor("${key}")]`), code);
});

test('bind<AbstractLogger>(ConsoleLogger) emits { provide: AbstractLogger, useClass: ConsoleLogger }', (t) => {
  const root = diProject(t, {
    'logger.ts': `export abstract class AbstractLogger { abstract log(msg: string): void; }
export class ConsoleLogger extends AbstractLogger { log(_msg: string): void {} }
`,
    'providers.ts': `import { bind } from '@hyperts/di';
import type { AbstractLogger } from './logger.js';
import { ConsoleLogger } from './logger.js';

export const loggerProvider = bind<AbstractLogger>(ConsoleLogger);
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'providers.ts');
  assert.ok(code.includes("import { AbstractLogger } from './logger.js';"), code);
  assert.ok(code.includes('export const loggerProvider = ({ provide: AbstractLogger, useClass: ConsoleLogger });'), code);
});

test('cross-package TypeId uses package-qualified normalized key and does not leak uninstantiated generic base interfaces', (t) => {
  const root = diProject(t, {
    'user.ts': 'export class User {}\n',
    'hierarchy.ts': `import { Injectable } from '@hyperts/di';
import type { IExternalClock } from '@acme/contracts';
import { User } from './user.js';

export interface IBase<T> { get(): T; }
export interface IDerived extends IBase<User> { tag(): string; }
export class BaseRepo<T> { get(): T | undefined { return undefined; } }

@Injectable()
export class ServiceImpl extends BaseRepo<User> implements IDerived, IExternalClock {
  tag(): string { return 'ok'; }
  now(): number { return 0; }
}
`,
  });

  writeFile(root, 'node_modules/@acme/contracts/package.json', JSON.stringify({
    name: '@acme/contracts',
    version: '1.0.0',
    type: 'module',
    exports: { '.': { types: './dist/clock.d.ts' } },
  }));
  writeFile(root, 'node_modules/@acme/contracts/dist/clock.d.ts', 'export interface IExternalClock { now(): number; }\n');

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'hierarchy.ts');
  assert.ok(code.includes('__golem_typeIdFor("@acme/contracts/clock:IExternalClock")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:BaseRepo<src/user.ts:User>")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:IDerived")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/hierarchy.ts:IBase<src/user.ts:User>")'), code);
  assert.ok(!code.includes('__golem_typeIdFor("src/hierarchy.ts:IBase")'), `uninstantiated IBase must not leak:\n${code}`);
});

test('malformed bind calls/instantiations (RUNDI1004), inherited @Module ctor (RUNDI1003), and accessor/method @Inject (RUNDI1002) report errors', (t) => {
  const root = diProject(t, {
    'edge-diags.ts': `import { Injectable, Inject, Module, bind } from '@hyperts/di';

const TOKEN = Symbol('TOKEN');
interface IClock { now(): number; }
class FixedClock implements IClock { now(): number { return 0; } }

class BaseWithCtor {
  constructor(readonly dep: string) {}
}

@Module({})
export class InheritedBadModule extends BaseWithCtor {}

@Injectable()
export class BadMembers {
  @Inject(TOKEN)
  get value(): unknown { return undefined; }

  @Inject(TOKEN)
  set value(_v: unknown) {}

  @Inject(TOKEN)
  init(): void {}
}

const args: [typeof FixedClock] = [FixedClock];
export const spreadBind = bind<IClock>(...args);
export const optBind = bind?.<IClock>(FixedClock);
export const refBind = bind<IClock>;
`,
  });

  const result = scanDi(root);
  const codes = result.diagnostics.map((diag) => diag.code);
  assert.deepEqual(codes, ['RUNDI1003', 'RUNDI1002', 'RUNDI1002', 'RUNDI1002', 'RUNDI1004', 'RUNDI1004', 'RUNDI1004']);
});

test('parameterized and partially-specialized generic interface aliases produce canonical non-colliding TypeId keys across implements, bind, and constructor', (t) => {
  const root = diProject(t, {
    'repos.ts': `export class Tenant { readonly id = 't'; }
export class Admin { readonly id = 'a'; }
export class User { readonly id = 'u'; }
export interface IRepo<T> { get(): T; }
export type RepoAlias<T> = IRepo<T>;
export interface IScopedRepo<Scope, Entity> { scope(): Scope; entity(): Entity; }
export type TenantRepo<T> = IScopedRepo<Tenant, T>;
export type AdminRepo<T> = IScopedRepo<Admin, T>;
`,
    'use-repos.ts': `import { Injectable, bind } from '@hyperts/di';
import { Admin, Tenant, User, type AdminRepo, type RepoAlias, type TenantRepo } from './repos.js';

@Injectable()
export class PgUserRepo implements RepoAlias<User> {
  get(): User { return new User(); }
}

@Injectable()
export class PgTenantUserRepo implements TenantRepo<User> {
  scope(): Tenant { return new Tenant(); }
  entity(): User { return new User(); }
}

@Injectable()
export class PgAdminUserRepo implements AdminRepo<User> {
  scope(): Admin { return new Admin(); }
  entity(): User { return new User(); }
}

export const bAlias = bind<RepoAlias<User>>(PgUserRepo);
export const bTenant = bind<TenantRepo<User>>(PgTenantUserRepo);
export const bAdmin = bind<AdminRepo<User>>(PgAdminUserRepo);

@Injectable()
export class Consumer {
  constructor(
    readonly r: RepoAlias<User>,
    readonly t: TenantRepo<User>,
    readonly a: AdminRepo<User>,
  ) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'use-repos.ts');
  assert.ok(code.includes('__golem_describeClass(PgUserRepo, { provides: [__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>")'), code);
  assert.ok(code.includes('export const bAlias = __golem_bindId(__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>"), PgUserRepo);'), code);
  assert.ok(code.includes('export const bTenant = __golem_bindId(__golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Tenant,src/repos.ts:User>"), PgTenantUserRepo);'), code);
  assert.ok(code.includes('export const bAdmin = __golem_bindId(__golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Admin,src/repos.ts:User>"), PgAdminUserRepo);'), code);
  assert.ok(
    code.includes('__golem_describeClass(Consumer, { params: [__golem_typeIdFor("src/repos.ts:IRepo<src/repos.ts:User>"), __golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Tenant,src/repos.ts:User>"), __golem_typeIdFor("src/repos.ts:IScopedRepo<src/repos.ts:Admin,src/repos.ts:User>")]'),
    code,
  );
});

test('top-level forward class reference across const and function statements emits describeClass after the referenced class (no TDZ)', (t) => {
  const root = diProject(t, {
    'forward-tdz.ts': `import { Injectable } from '@hyperts/di';

@Injectable()
export class ServiceA {
  constructor(readonly b: ServiceB) {}
}

export const TOKEN = Symbol('TOKEN');
export function helper(): number { return 1; }

@Injectable()
export class ServiceB {}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'forward-tdz.ts');
  const classBPos = code.indexOf('export class ServiceB {}');
  const descAPos = code.indexOf('__golem_describeClass(ServiceA,');
  assert.ok(classBPos >= 0 && descAPos > classBPos, `describeClass(ServiceA) must be emitted after class ServiceB:\n${code}`);
});

test('same-named interfaces in distinct namespaces emit distinct qualified TypeId keys', (t) => {
  const root = diProject(t, {
    'namespaces.ts': `import { Injectable, bind } from '@hyperts/di';

export namespace First {
  export interface IService { run(): string; }
}

export namespace Second {
  export namespace Inner {
    export interface IService { run(): number; }
  }
}

@Injectable()
export class FirstImpl implements First.IService {
  run(): string { return 'first'; }
}

@Injectable()
export class SecondImpl implements Second.Inner.IService {
  run(): number { return 2; }
}

export const bindFirst = bind<First.IService>(FirstImpl);
export const bindSecond = bind<Second.Inner.IService>(SecondImpl);

@Injectable()
export class Consumer {
  constructor(readonly a: First.IService, readonly b: Second.Inner.IService) {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'namespaces.ts');
  assert.ok(code.includes('__golem_typeIdFor("src/namespaces.ts:First.IService")'), code);
  assert.ok(code.includes('__golem_typeIdFor("src/namespaces.ts:Second.Inner.IService")'), code);
  assert.ok(!code.includes('__golem_typeIdFor("src/namespaces.ts:IService")'), code);
});

test('forward-referenced sibling classes inside function blocks and namespaces emit describeClass after the referenced class and before return', (t) => {
  const root = diProject(t, {
    'scoped-forward.ts': `import { Injectable } from '@hyperts/di';

export function buildScoped() {
  @Injectable()
  class ScopedA {
    constructor(readonly b: ScopedB) {}
  }

  @Injectable()
  class ScopedB {}

  return ScopedA;
}

export namespace Ns {
  @Injectable()
  export class NsA {
    constructor(readonly b: NsB) {}
  }

  @Injectable()
  export class NsB {}
}
`,
  });

  const result = scanDi(root);
  assert.deepEqual(result.diagnostics, []);
  const code = rewritten(root, result, 'scoped-forward.ts');
  const scopedBPos = code.indexOf('class ScopedB {}');
  const descScopedAPos = code.indexOf('__golem_describeClass(ScopedA,');
  const returnPos = code.indexOf('return ScopedA;');
  assert.ok(scopedBPos >= 0 && descScopedAPos > scopedBPos && descScopedAPos < returnPos, code);

  const nsBPos = code.indexOf('export class NsB {}');
  const descNsAPos = code.indexOf('__golem_describeClass(NsA,');
  assert.ok(nsBPos >= 0 && descNsAPos > nsBPos, code);
});
