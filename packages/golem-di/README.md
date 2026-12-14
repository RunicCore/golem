# @exprtlabs/golem-di

Compile-time dependency injection rewrite participant for `@hyperts/di` and `@runic/core`.

## Configuration

Enable the `hyperts` extension under the `di` block in `golem.yaml`:

```yaml
version: 1
di:
  extensions:
    hyperts: {}
```

## What It Rewrites

- Emits `describeClass(...)` metadata for classes decorated with `@Injectable`, `@Controller`, or `@Module`, subclasses inheriting from them, and classes implementing lifecycle hook interfaces (`OnModuleInit`, `OnApplicationBootstrap`, `OnModuleDestroy`, `BeforeApplicationShutdown`, `OnApplicationShutdown`).
- Resolves constructor parameter tokens (concrete classes, promoting `import type` bindings to value imports; interfaces and generic instantiations via `typeIdFor`; `@Inject(...)` and primitives as `undefined`), transitive `provides` tokens, declared `hooks`, and direct compiled `factory` functions for non-abstract classes.
- Rewrites `bind<T>(Impl)` calls to `bindId(typeIdFor(...), Impl)`.
- Reports compile-time diagnostics `RUNDI1001`–`RUNDI1005` for lifecycle methods without matching `implements`, `@Inject` on class members (properties, accessors, or methods), `@Module` constructors with own or inherited parameters, malformed or non-named `bind<T>` calls/instantiations, and anonymous `export default class` declarations.
