# Configuration

Look up every `golem.yaml` key with its type, default and effect.

Put `golem.yaml` in the project that owns the source files. Paths in the file are relative to its directory. The `--config` value is relative to the current directory.

- `version: 1` selects the configuration format. It is independent of the package release.
- `tsconfig` names the TypeScript project. Every job reads it: `golem generate`, `golem check` and `golem build`, and the Vite and esbuild plugins and the Node loader, which open the same project from `golem.yaml`. They read the `config` option of the plugin, then `GOLEM_CONFIG`, then `./golem.yaml`.
- `validation` and `allowAny` apply to every job. `exact` applies to the model block and to the models that the docs jobs describe. A named `IObject` or `IModel` can still set `validation`, `allowAny` and `exact` for that declaration.
- A top-level key that is not a root key names a [block](#blocks). The package that registers the block validates it.
- Unknown keys are errors.
- Golem writes `.golem/schema.json`, a JSON Schema for `golem.yaml` that holds the root keys and the keys of each installed package block. To get completion in your editor, put `# yaml-language-server: $schema=.golem/schema.json` on the first line of `golem.yaml`. A schema part that is missing or broken gives a warning, and the editor does not complete that block.
- Configure at least one block that declares a job.

## Blocks {#blocks}

A block is a top-level key of `golem.yaml` that one installed package registers. The block holds the jobs of that package and its options. Golem knows no package by name: it reads the `golem` field in the `package.json` of each installed package ([register a block](/reference/generator-api#register-a-block)).

| Block | Registered by | Jobs it declares |
| --- | --- | --- |
| [`model`](#model-block) | `@exprtlabs/golem-model` | One models job: all generated codecs and validators inside `model.output` (default `.golem/models`) |
| [`ts-openapi`](#ts-openapi-block) | `@exprtlabs/golem-ts-openapi` | One docs job for each `docs` entry: an OpenAPI document from controllers |
| [`openapi-ts`](#openapi-ts-block) | `@exprtlabs/golem-openapi-ts` | One SDK job for each `sdks` entry: a TypeScript SDK from an OpenAPI document |

A package from another author registers its own block name. Write that block under its name and follow the documentation of the package.

- Golem finds the packages in the `dependencies`, `devDependencies` and `optionalDependencies` of every `package.json` from the folder of `golem.yaml` up to the first one with `workspaces` or a `pnpm-workspace.yaml` beside it. It also reads the nearest `package.json` itself, so an app can register its own block.
- A block that no installed package registers stops loading. The message lists the installed golem packages and their blocks.
- Two packages that register one block stop loading. The message names both.
- A package cannot register a root key as its block.

## Root keys

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `version` | literal `1` | Yes | — | Configuration format version |
| `tsconfig` | path | No | `tsconfig.json` | The project's tsconfig, relative to `golem.yaml` |
| `validation` | `true`, `false` or `sanity` | No | `true` | Level of the generated runtime checks ([levels](#validation-profiles)). Any other value is an error. |
| `allowAny` | boolean | No | `false` | Fields typed `any` or `unknown` in models |
| `exact` | boolean | No | `true` | Rejection of extra properties in models |
| `unknownFormats` | `warn` or `error` | No | `error` | Action for a schema `format` that golem does not check |

- `tsconfig` must name an existing file when you set the key. Name a build-specific file such as `tsconfig.build.json` or `tsconfig.app.json` to give every job its `paths` and options. A tsconfig nearer to a job root is not read.
- One `golem.yaml` serves one tsconfig ([what the tsconfig needs](/reference/cli#what-the-tsconfig-needs)). A tsconfig that has only `references` stops every job: name one referenced project.
- A named `IObject` or `IModel` with `{ validation: true | false | 'sanity' }` sets the default level of its declaration. The level is at or below the project level ([Validation profiles](#validation-profiles)).
- `allowAny: true` permits those fields. A declaration can override it ([`any` and `unknown`](/guide/field-types#any-and-unknown)).
- `exact: false` admits keys that a model does not list. A declaration can override it ([Objects and exact](/guide/field-types#objects-and-exact)).
- `unknownFormats: error` stops generation with [`VALIDATE_UNKNOWN_FORMAT`](/reference/diagnostics#validate-unknown-format). `warn` reports the format and skips its check.

```yaml
version: 1
validation: true
allowAny: false
exact: true
unknownFormats: error
openapi-ts:
  sdks:
    - input: api.yaml
      output: sdk
      name: Tasks
model: {}
```

## Job order {#job-order}

Golem derives the order of the jobs from what each job reads and writes. The order of the blocks in the file does not set it, except as a tie-break.

- A job runs after each job whose output file it reads. An SDK job reads its `input`, so the docs job that writes that document runs first.
- A job that reads your TypeScript program is a program reader: the models job and each docs job. A job that does not read the program runs before the program readers, unless a read in the other direction decides the order.
- The models job reads the SDK folders of the SDKs in `mode: golem`, because it writes their checks and conversions. Those SDK jobs run before it.
- Two program readers that do not read each other run in the order of `golem.yaml`.
- Jobs that read each other's output in a circle stop loading. The message names the jobs.

So a docs job, an SDK job in `mode: golem` and the models job run in that order. Without a link between the docs job and the models job, the one listed first runs first. The document is the same in both orders.

A program reader leaves out the files of the jobs that run after it. Because model classes extend `model<T>()` with zero imports from generated files, controllers and models type-check directly with no stub pass. A controller that reaches a later job's output stops with [`RUNM1084`](/reference/diagnostics#runm1084).

## Output paths

The `output` of a job marks where it writes its main files. Golem replaces only files that it generated ([files Golem owns](/guide/watch#files-golem-owns)).

Each kind of job writes its files in one place:

- A job of another package writes below the folder or file that its package documents.
- An SDK job writes only below its `output` directory.
- A docs job writes only its `output` document.
- The models job writes every generated model file (local models, controller DTOs, shared models, golem-mode SDK codecs and `models.validators.generated.ts`) inside its `output` (default `.golem/models`). Zero `*.generated.ts` files are written beside source files in `src/`.

These rules apply to every `output`:

- An `output` is relative to `golem.yaml`. For example, `output: ../shared-sdk` writes an SDK to a sibling folder.
- Outputs of different jobs must not overlap. An output inside another output stops loading `golem.yaml`.
- No job output holds `golem.yaml` or Golem's state files inside `.golem/` (the models job owns `.golem/models` by default).
- Two artifacts for one file, or an artifact for `golem.yaml` itself, stop generation with `Generated output collision`.
- A destination that leaves its `output` through a symbolic link stops generation before any write.
- An SDK `input` may be absent on the first run when a docs job writes that exact file.

## Validation profiles

`validation` sets how much golem checks at run time. It is also the highest level that any model or call can use.

| Profile | Runtime behavior | Application setup |
| --- | --- | --- |
| `validation: true` (default) | Generated checks in TypeScript validator modules beside the models and the SDK. They check every rule. | None |
| `validation: sanity` | Generated checks of the JSON shape only. | None |
| `validation: false` | Conversion without generated checks | No `validate: true` or `validate: 'sanity'` calls. They throw `LibErrorKind.ValidationUnavailable`. |

With `validation: true`, the checks cover nested models and custom bindings. Compile the generated files with the rest of the project.

### What sanity checks

Sanity finds a value that has the wrong shape. It never rejects a value that the full level accepts.

| Sanity checks | Sanity skips |
| --- | --- |
| JSON types | Value limits: string length, `pattern`, formats other than `date-time`, number ranges, `multipleOf`, array and property counts, `uniqueItems` |
| Required keys | [`TValidation`](/guide/tags#add-a-custom-field-rule) functions |
| Extra keys, when the model is `exact` | The instance rules of your application ([`extend()`](/guide/validation#instance-rules)) |
| Union tags, enums and `const` values | |
| Tuple length | |
| `date-time` format | |

### Level of one model

A named `IObject` or `IModel` sets its own default level with `{ validation: true | false | 'sanity' }`. A call without a `validate` option uses that level.

- The model level is at or below the project level. A model above it stops generation with [`RUNM1089`](/reference/diagnostics#runm1089).
- A model with `{ validation: false }` gets no validators. A call cannot check it: `validate: true` and `validate: 'sanity'` throw `LibErrorKind.ValidationUnavailable`.
- A nested model is checked at the level of the call that reaches it, not at its own default.
- A call can choose a level for itself ([Choose a level for one call](/guide/validation#choose-a-level-for-one-call)).

### Level of an SDK

A generated client validates at the level of its SDK. It has no option for one call.

A model job refuses an SDK that was generated at another level than the app. The message names both levels, for example `validation: manifest sanity, project true`.

Custom predicates and serde bindings must be exported functions that the generator can import. An unresolved binding or imported schema stops generation with a diagnostic.

A `format` is checked only when golem implements it:

- These formats are checked: `date-time`, `date`, `time`, `duration`, `email`, `hostname`, `ipv4`, `ipv6`, `uri`, `uri-reference`, `uuid`, `regex`, `byte`, `json-pointer`, `relative-json-pointer`, `int32`, `int64`, `float` and `double`.
- `int64` accepts whole numbers from −9007199254740991 to 9007199254740991 (`Number.MAX_SAFE_INTEGER`). JSON numbers in JavaScript cannot carry a larger integer exactly, so golem rejects it instead of rounding it. The `Integer` tag and `type: integer` follow the same range.
- The formats `password`, `binary` and `media-range` are known and check nothing.
- Any other format stops generation. Set `unknownFormats: warn` to report it as a warning and skip its check.

Disabling validation does not disable conversion guards, codecs, JSON representability checks or generation diagnostics.

## The `ts-openapi` block {#ts-openapi-block}

Install `@exprtlabs/golem-ts-openapi` to use the `ts-openapi` block. Its `docs` list holds one docs job for each document. A job reads static NestJS controller contracts. It does not start Nest and does not reproduce module registration. Use `sources` to read only selected controllers. Its `extensions` key turns on [the `nest` extension](#nest-extension). The block needs `docs`, `extensions`, or both.

Each entry of `docs` takes these keys. `docs` holds at least one entry. A docs job scans from the folder of `golem.yaml`. That folder must lie inside the folder of the `tsconfig`. To read the controllers of another project, put `golem.yaml` in that project. A docs job uses the `model` block of the same file, when there is one, to match a shared model of the app to its model.

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `sources` | array of paths | No | — | Config-relative controller files. Without it, the job scans `src/**` below the folder of `golem.yaml` for the `suffixes`. |
| `suffixes` | array of strings | No | `[".controller.ts"]` | File-name endings that make a file below `src` of the folder of `golem.yaml` a controller source. Each entry starts with `.`, ends in `.ts`, `.mts` or `.cts`, appears once, and does not end in `.generated.<ext>`. A suffix does not end in `.d.ts`, `.d.mts` or `.d.cts`, because a declaration file is not a source. |
| `output` | path | Yes | — | One config-relative `.json`, `.yaml` or `.yml` document. |
| `openapiVersion` | `'3.2.0'` or `'3.1.2'` | No | `3.2.0` | Document dialect. Use `3.1.2` for consumers that need it. A contract that `3.1.2` cannot represent stops generation. |
| `info` | object | Yes | — | OpenAPI information object with the API `title` and `version`. |
| `servers` | array of objects | No | — | OpenAPI server objects, each with a `url`. On `3.2.0` a server can also take a `name`, unique in the list. |
| `tags` | array of objects | No | — | OpenAPI tag objects with a `name` and an optional description. |
| `securitySchemes` | object | No | — | Named OpenAPI security schemes that controller metadata references. |
| `globalPrefix` | string | No | — | Prefix for every route. Match the Nest application configuration. |
| `uriVersioning` | object | No | — | URI versioning with an optional `type` (`URI`, `uri` or `0`), a `prefix` (default `v`) and a `defaultVersion` as a string or an array of strings. Set it when controllers declare versions. |
| `maxResultBytes` | positive integer | No | `1048576` (1 MiB) | The largest result of a [route helper](/reference/nestjs#route-helpers), counted in bytes of JSON. A path or version that folds to more stops generation with [`RUNT2106`](/reference/diagnostics#runt2106). Raise it only when a result is large on purpose. A changed value runs the job again. |

```yaml
# backend/golem.yaml
version: 1
ts-openapi:
  docs:
    - output: api/payments.yaml
      info:
        title: Payments API
        version: '1'
      globalPrefix: api
      uriVersioning:
        prefix: v
        defaultVersion: '1'
openapi-ts:
  sdks:
    - input: api/payments.yaml
      output: sdk
      name: Payments
```

- This `golem.yaml` lies in the `backend` folder, beside that folder's `tsconfig.json`. Every path is relative to `golem.yaml`. To use another file, set [`tsconfig`](#root-keys).
- Route helpers and query objects follow the rules of [NestJS controllers](/reference/nestjs). A query object on each OpenAPI version follows [query compatibility](/reference/nestjs#query-compatibility).

### The `nest` extension {#nest-extension}

The `nest` extension turns on the NestJS side of the build rewrite for `NestModelInterceptor`: the codec decorators on `@Body()` and `@Query()` parameters and on returns, and the [`RUNM1081`](/reference/diagnostics#runm1081) checks. Write it under `extensions` in the `ts-openapi` block. An empty entry takes the defaults.

```yaml
version: 1
ts-openapi:
  extensions:
    nest: {}
model: {}
```

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `nonModelInputs` | `warn` or `error` | No | `error` | Action for a `@Body()` or `@Query()` parameter that `NestModelInterceptor` rejects: a type that is no `IModel` or `IObject`, or a combination of parameters of one handler that it cannot convert |

- A docs job does not turn the extension on, and an import of `NestModelInterceptor` does not turn it on. A block with only `extensions` and no `docs` is valid, for an app that has a `model` block and no docs job.
- Without the extension there is no `RUNM1081`, and `NestModelInterceptor` throws an error that tells you to add it.
- The extension covers `golem build`, `golem check`, the Vite plugin, the esbuild plugin and the Node loader.
- `nonModelInputs` covers a parameter whose type is no model, whole or one field. It also covers the parameters of one handler that the interceptor cannot convert together: an optional one-field model or whole `@Body()`, a whole parameter with a one-field parameter of the same source, parameters that read the same value as different models, and a whole `@Query()` array.
- `error` stops with [`RUNM1081`](/reference/diagnostics#runm1081). `warn` continues. `golem build` and `golem check` print the warning. The plugins and the loader print nothing. Set `warn` when your own interceptor handles those parameters.
- The app imports `NestModelInterceptor` from `@exprtlabs/golem-ts-openapi/nest`. Install `@exprtlabs/golem-ts-openapi` in `dependencies`, with `@nestjs/common` and `rxjs` ([NestJS requests](/guide/nestjs-requests)).

## The `openapi-ts` block {#openapi-ts-block}

Install `@exprtlabs/golem-openapi-ts` to use the `openapi-ts` block. Its `sdks` list holds one SDK job for each SDK. Each job reads one YAML or JSON document and writes one SDK directory. A block with no `sdks` declares no job. Its `extensions` key turns on [the `mobx` extension](#mobx-extension). The block needs `sdks`, `extensions`, or both.

Each entry of `sdks` takes these keys:

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `input` | path | Yes | — | Config-relative OpenAPI YAML or JSON file. A docs job of the file may write it. |
| `output` | path | Yes | — | Config-relative SDK output directory. |
| `name` | string | No | — | Prefix for generated client and operation types. |
| `remoteHosts` | array of strings | No | `[]` | The hosts that a remote reference can load from. An entry such as `schemas.example` allows the default HTTPS port only. An entry with a port, such as `schemas.example:8443`, allows that port only. Without a list, the job loads no remote reference. |
| `maxRefBytes` | positive integer | No | `5242880` | Maximum bytes to read from one referenced document, local or remote. |
| `maxRefDocuments` | positive integer | No | `256` | Maximum referenced documents, local ones included. |
| `refTimeoutMs` | positive integer | No | `10000` | Timeout for a remote reference read, in milliseconds. |
| `dates` | `date` or `temporal` | No | `date` | `temporal` maps `format: date-time` to `Temporal.Instant`, `date` to `Temporal.PlainDate` and `duration` to `Temporal.Duration`. [`@exprtlabs/golem/temporal`](/reference/runtime-api#temporal) converts them. `time` stays a string. With `temporal`, `format: duration` in the document means the Temporal form, in every position. It accepts the text that Temporal writes, such as `PT0.5S`, `PT1H30S` and `P1Y2D`. With `date`, a `duration` string keeps the RFC 3339 format. Encoding a `Temporal.Instant` writes `Z`, so the original offset is lost. |
| `mode` | `standalone` or `golem` | No | `standalone` | The kind of SDK ([modes](#sdk-modes)). `golem` needs a `model` block in the same file. |

### SDK modes {#sdk-modes}

| | `standalone` (default) | `golem` |
| --- | --- | --- |
| For | A team that gets a ready SDK and has no golem setup | An app that runs golem with its own models in the same `golem.yaml` |
| The SDK holds | The client, types, checks, conversions and a copy of the golem runtime that it uses | The client and types only |
| Checks and conversions | Written by the SDK job | Written by the models job, together with your models |
| Installs | Nothing from golem; `temporal-polyfill` with `dates: temporal` | `@exprtlabs/golem` |
| [`mobx` extension](#mobx-extension) | Error [`OPENAPI_MOBX_NEEDS_GOLEM_MODE`](/reference/diagnostics#openapi-mobx-needs-golem-mode) | Allowed |

- Both modes write no model classes. A response is a plain object of the SDK type, with converted values such as `Temporal` dates. A class with methods is your own model over the SDK type ([SDK types in your models](/guide/models-and-client)).
- `mode: golem` without a `model` block in the same `golem.yaml` stops loading. The message says that no job provides `CodecsHost`.
- A `golem` SDK lies in a folder below the folder of `golem.yaml`. The models job writes its checks and conversions below `model.output`.
- A `standalone` SDK needs no `model` block.
- An SDK that you install from a package is a `standalone` SDK.
- The mode is part of the job input, so changing it generates the SDK again.
- Both modes take the [`validate` option](/guide/client-usage#lower-the-checks) per client and per call.

The generator assembles local and allowed remote `$ref`s into one document. These rules apply:

- Local references stay within the directory of the input document.
- Schemas from other files become components named after their path.
- A root component that is only a `$ref` to an external file keeps its own name.
- A root component with a `$ref` and other keys is not an alias, so its target gets the path-based name.
- Two sources with the same name stop generation. The message names both locations.

```text
schemas/user.json → component schemas.user (model SchemasUser)
components.schemas.Money: { $ref: './money.json' } → component Money
```

Reference limits (`maxRefBytes`, `maxRefDocuments` and `refTimeoutMs`) apply also with `validation: false`. That flag controls only the generated runtime checks.

### The `mobx` extension {#mobx-extension}

The `mobx` extension makes the validators of your class models and the operations of a `golem` SDK observable. Write it under `extensions` in the `openapi-ts` block. The extension has no keys: an empty entry turns it on.

```yaml
version: 1
openapi-ts:
  extensions:
    mobx: {}
model: {}
```

- A block with only `extensions` and no `sdks` is valid, for a project with a `model` block and no SDK job. The validators of the models are then observable, with `validation` other than `false`.
- Each operation of a `golem` SDK gets an observable `loading` ([Call operations](/guide/client-usage#observe-loading-with-mobx)). An SDK in `mode: golem` needs a `model` block in the same file.
- A `standalone` SDK in a block with the extension stops generation with [`OPENAPI_MOBX_NEEDS_GOLEM_MODE`](/reference/diagnostics#openapi-mobx-needs-golem-mode). Set `mode: golem`, or remove the extension.
- Without the extension, generated files import no MobX.
- The app imports `asGenObservable` from `@exprtlabs/golem-openapi-ts/mobx` and `getValidator` from `@exprtlabs/golem-openapi-ts/mobx-validation` ([Runtime API](/reference/runtime-api#mobx)).
- The generated files import the MobX runtime of `@exprtlabs/golem-openapi-ts` at run time. Install `@exprtlabs/golem-openapi-ts` in `dependencies`, with `mobx` ([MobX and React](/guide/mobx)).

## The `model` block {#model-block}

Install `@exprtlabs/golem-model` to use the `model` block. The block declares one models job. `model: {}` turns it on with every default. The job scans from the folder of `golem.yaml`.

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `sources` | array of paths | No | — | Config-relative model files with any `.ts`, `.mts` or `.cts` name. Each file must export an `IModel` or `IObject` alias and must lie inside the folder of `golem.yaml` ([RUNM1075](/reference/diagnostics#runm1075)). Without `sources`, every file below `src` of that folder and every file that the tsconfig includes or imports is a model source when it ends in one of the `suffixes`. A model source outside that folder is a [shared model file](/guide/shared-models#where-each-app-writes). The job skips a discovered file that has no `IModel` or `IObject` alias. |
| `suffixes` | array of strings | No | `[".model.ts", ".models.ts"]` | File-name endings that make a file a model source. Each entry starts with `.`, ends in `.ts`, `.mts` or `.cts`, appears once, and does not end in `.generated.<ext>`. A suffix does not end in `.d.ts`, `.d.mts` or `.d.cts`, because the declaration form of each suffix is a model source already. |
| `output` | path | No | `.golem/models` | The folder that holds all generated model files: local models, controller DTOs, shared models, golem-mode SDK codecs and `models.validators.generated.ts`. It must lie inside the tsconfig directory and must not overlap another job. |
| `issueMessages` | object | No | — | Turns on field-owner stamping in generated validators and emits scan-only TypeScript files for i18n key extractors ([`issueMessages`](#issue-messages)). Omitted leaves validators without field owners and writes no scan file. |
| `stringGuard` | `false`, string or object | No | — | Project-level synchronous predicate run on authored string fields ([`stringGuard`](#string-guard)). Omitted or `false` runs no string guard. |

All generated model files are emitted inside `model.output` (default `.golem/models`), so zero `*.generated.ts` files are written beside source files in `src/`. When `ts-openapi` (`docs` or `extensions.nest`) is configured beside `model`, Golem automatically discovers inline `IObject` and `IModel` declarations in NestJS controller files (`*.controller.ts` or configured controller `sources`/`suffixes`) and emits their codecs into `.golem/models/`; you do not need to add `.controller.ts` to `model.suffixes`. Explicit `sources` must be non-empty and must not repeat a path. A source file may be one that an earlier job writes.

```yaml
version: 1
allowAny: false
model:
  sources:
    - src/task.model.ts
    - src/payment-editor.model.ts
  output: .golem/models
```

### `issueMessages` {#issue-messages}

`issueMessages: {}` turns on field-owner stamping (`<Declaration>.<field>`) and emits a scan-only TypeScript file listing every reachable shared key and field key for i18n extractors ([Translate messages](/guide/validation#translate-messages)).

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `function` | string | No | `'t'` | Translator identifier or dotted member expression written in the scan file, such as `t` or `i18n.t`. |
| `output` | path | No | `<model.output>/issue-messages.generated.ts` | Config-relative path of the root scan file. Must lie inside the folder of `golem.yaml` and must not be a directory. |
| `packages` | array of paths | No | `[]` | Unique config-relative subfolders inside the folder of `golem.yaml`. Each folder receives `<package>/issue-messages.generated.ts` for models declared under it, and the root `output` file holds the remaining keys with zero duplicates across files. |

```yaml
version: 1
model:
  issueMessages:
    function: t
    output: src/i18n/issue-messages.generated.ts
    packages:
      - packages/billing
```

Two compiled models with the same declaration name stop generation with [`RUNM1093`](/reference/diagnostics#runm1093) when `issueMessages` is enabled.

### `stringGuard` {#string-guard}

`stringGuard` attaches one project-level synchronous predicate to authored string fields without tagging each field individually. Omitting `stringGuard` or setting `stringGuard: false` turns it off.

```yaml
version: 1
model:
  # Shorthand: equivalent to { fn: ..., applyOn: ingress }
  stringGuard: ./src/guards#assertPlainText
```

```yaml
version: 1
model:
  stringGuard:
    fn: '@scope/pkg/text#assertPlainText'
    applyOn: both
```

| Key | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `fn` | string | Yes | — | Module specifier and exported function name in `<module>#<export>` form. |
| `applyOn` | `'ingress'` or `'both'` | No | `'ingress'` | When the guard runs: `'ingress'` checks `parse<T>()` and `fromWireFormat<T>()` only; `'both'` also checks `validate<T>()`, `assert<T>()`, `stringify<T>()`, and `toWireFormat<T>()`. |

- **When it runs (`applyOn`)**:
  - `'ingress'` (default) runs during `parse<T>()` and `fromWireFormat<T>()`, including after a `TSerde` deserializer decodes to a string. It does not run during `stringify<T>()`, `toWireFormat<T>()`, `validate<T>()`, or `assert<T>()`.
  - `'both'` runs on ingress and on `validate<T>()`, `assert<T>()`, `stringify<T>()`, and `toWireFormat<T>()`.
- **Predicate contract**: Export a single callable synchronous function accepting a `string` (at most one required parameter) and returning `boolean | string`. Returning `true` passes; returning `false` reports a `string_guard` issue under the shared key `golem.string_guard`; returning a non-empty string supplies that message directly.
- **Module specifiers**: Use either a bare package specifier (such as `@scope/pkg/text#assertPlainText`) or a path relative to `golem.yaml` (such as `./src/guards#assertPlainText`). A relative guard file must be an emitted non-declaration TypeScript source included by `tsconfig` ([`RUNM1094`](/reference/diagnostics#runm1094)). The guard cannot live in a model source file ([`RUNM1065`](/reference/diagnostics#runm1065)) or use a reserved generated local name ([`RUNM1088`](/reference/diagnostics#runm1088)).
- **Per-field opt-out**: Pass `{ skipStringGuard: true }` as the optional third type argument to `TSerde`: `string & TSerde<typeof encode, typeof decode, { skipStringGuard: true }>`. Combining plain `string` with a `TSerde`-tagged string subtype in a union collapses to `string` in TypeScript and stops generation with [`RUNM1095`](/reference/diagnostics#runm1095).
- **Scope**: `stringGuard` applies only to authored models in the project when `validation: true` is active. It is skipped at `validation: 'sanity'` and `validation: false`, and it is never emitted into OpenAPI documents or applied to consumed SDKs.

Models from a [shared folder or package](/guide/shared-models) are generated in the `model.output` of each app.

## Blocks from other packages {#other-blocks}

A package that registers a block reads the key of that block. Install the package, list it in a `package.json` of your project, and write the block under the name that the package documents. For example, a package that registers the block `payment-events` is configured like this:

```yaml
payment-events:
  output: src/events
  events:
    PaymentCaptured: { paymentId: string, amount: string }
```

The package decides the keys of its block and checks them. Each generated file of the package starts with `/* Generated by <package>. Do not edit. */` ([files Golem owns](/guide/watch#files-golem-owns)). To write such a package, [register a block](/reference/generator-api#register-a-block) as [Write a generator](/guide/generators) shows.
