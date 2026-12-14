# Diagnostics

Find what a generator error code means and how to fix it.

An error prints its code, location when known, and message, then stops generation; a warning prints the same and lets generation continue, as its entry below notes. The printed line may also carry a severity word next to the code. A file in a message is relative to the working directory.

## Controller generator (NEST)

### NEST1001

**No exported controllers.** No exported class decorated with `@Controller` exists among the configured source files. **Fix:** Export at least one `@Controller` class, or list the files that declare it in `sources` of the docs job. When you call `generate` in code, pass them as its `sources` option.

### NEST1002

**No controller sources.** No file that ends in one of the controller `suffixes` (default `.controller.ts`) exists under `src` of the job `root`, and the docs job has no `sources`. **Fix:** Add a controller file, or list the controller files in `sources` of the docs job. When you call `generate` in code, pass them as its `sources` option.

### NEST1101

**Unsupported Nest parameter.** A parameter decorator injects Nest-specific runtime state that has no OpenAPI mapping. Cases:

- `@UploadedFile()`, `@UploadedFiles()`, `@RawBody()` or `@HostParam()` is used.
- `@Res()` or `@Response()` is used without the setup OpenAPI needs: non-inline options, or no explicit Swagger success response.

**Fix:**

- Remove the decorator and describe the value through a supported parameter or body.
- For `@Res()`, write `{ passthrough: true }` inline, or add an explicit Swagger success response.

### NEST1102

**Unrepresentable Nest parameter.** A `@nestjs/common` parameter decorator this generator doesn't recognize is present — not a location decorator (`@Body`, `@Query`, `@Param`, `@Headers`) and not one of the explicitly unsupported ones. **Fix:** Remove the decorator, or replace it with a supported one.

### NEST1105

**Unknown parameter keys.** Flattening a whole `@Query()`/`@Param()`-style object fails because its type has an index signature, so its full set of keys isn't statically known. **Fix:** Declare named fields instead of an index signature, or name the parameter explicitly (`@Query('name')`) so it isn't flattened.

### NEST1106

**Non-primitive parameter.** Flattening a whole-object parameter finds no representable properties on it. **Fix:** Give the parameter object primitive properties to flatten, or name it explicitly and describe it with `@ApiQuery`, `@ApiParam`, or `@ApiHeader`.

### NEST1107

**Non-portable parameter.** A parameter's OpenAPI mapping isn't portable for the shape or version involved. Cases:

- Flattening it would need a non-primitive property.
- A named parameter is neither primitive nor, for `@Query('name')`, an `IModel` or `IObject`.
- A one-field `@Query('name')` model is an array of models or holds an array field, which a `deepObject` parameter cannot hold.
- On OpenAPI 3.2.0, a whole `@Query()` object (one `querystring` parameter) shares an operation with a one-field model or another query parameter.
- A `querystring` parameter needs OpenAPI 3.2.0.
- A request body combines a closed model (`additionalProperties: false`, the default of `IModel`) with a part that requires a property the model lacks: a required one-field `@Body('name')` or another whole `@Body()` model with a required field. No body satisfies both, and OpenAPI cannot describe the empty type.
- Two one-field `@Body('name')` parameters of one name have different types. A body property has one schema.

**Fix:**

- Use a named primitive parameter or an explicit Swagger contract.
- Keep a single whole-object query parameter on OpenAPI 3.2.0, or generate against OpenAPI 3.1.2, which writes the whole query as flat parameters.
- Send an array in a `@Body`.
- Generate against OpenAPI 3.2.0 for a `querystring` parameter.
- Declare the property in the model, make the model open with `{ exact: false }`, or read the body in one whole `@Body()`.

### NEST1108

**Lossy query flatten.** OpenAPI 3.1.2 flattens a whole `@Query()` object into independent parameters, and this object's constraints or codecs can't survive that. A union of models can't survive it either. **Fix:** Use OpenAPI 3.2, which writes a querystring parameter, or declare one model for the query.

### NEST1201

**Unsupported route decorator.** A route decorator, or one of its options, has no OpenAPI representation. Cases:

- An unsupported method decorator such as `@All()` or `@Sse()`.
- An unmapped `@RequestMapping({ method })`.
- A non-constant option on a route-level decorator such as `@Header()` or `@Version()`.
- A route method with a computed name, such as `[NAME]()`.
- A spread or a computed key in the options of `@Controller({ ... })`.

**Fix:**

- Exclude the route with `@ApiExcludeEndpoint()`.
- Or use a supported HTTP method decorator.
- Or make the decorator's option a compile-time constant.
- Or give a route method an identifier name.

### NEST1202

**Version without URI routing.** A method or class declares `@Version()`, but `uriVersioning` of the docs job isn't URI versioning, so the version has no distinct OpenAPI path. **Fix:** Set `uriVersioning: { type: 'URI' }` in the docs job, or remove `@Version()`.

### NEST1203

**Unsupported versioning type.** `uriVersioning` names a Nest versioning type other than `'URI'`. **Fix:** Set `uriVersioning` to `'URI'`, or an object with `type: 'URI'`.

### NEST1204

**Invalid versioning options.** `uriVersioning` is neither omitted nor an object describing URI versioning. **Fix:** Pass an object such as `{ type: 'URI', prefix: 'v', defaultVersion: '1' }`, or omit it.

### NEST1205

**Unsupported versioning mode.** `uriVersioning.type` names something other than URI versioning. **Fix:** Remove `uriVersioning.type`, or set it to `'URI'`; the static Nest adapter supports only URI versioning.

### NEST1206

**Host-based routing.** `@Controller({ host })` routes by request host, which has no portable OpenAPI path. **Fix:** Remove `host` from the `@Controller()` options and route by path instead.

### NEST1207

**Unsupported route path.** The route path uses `path-to-regexp` syntax OpenAPI paths can't express — wildcards, regular-expression parameters, quoted names, or more than 4 optional segments. **Fix:** Rewrite the path with plain `{param}`-style segments, splitting differing cases into separate routes; exclude the route with `@ApiExcludeEndpoint()` if it can't be rewritten.

### NEST1301

**Unsupported parameter location.** A parameter resolves to a location other than path, query, header, or cookie. **Fix:** Remove the parameter, or give it a supported location decorator (`@Param`, `@Query`, `@Headers`).

### NEST1302

**Missing parameter name.** A path, query, header, or cookie parameter has no name. **Fix:** Give the parameter a name, such as `@Param('id')` or `@ApiQuery({ name: 'id' })`.

### NEST1303

**Missing path parameter.** The route path has a `{placeholder}` with no matching `@Param()` declaration. **Fix:** Add the missing `@Param()` parameter, or remove the placeholder from the path.

### NEST1305

**Duplicate operation ID.** Two routes produce the same `operationId`, whether inferred from the method name or set explicitly. **Fix:** Set distinct `@ApiOperation({ operationId })` values, or change the route so the inferred name differs.

### NEST1306

**Duplicate route.** Two routes declare the same HTTP method and path after expanding versions and optional segments. **Fix:** Change one route's path or method, or remove the duplicate.

### NEST1307

**Extra path parameter.** `@Param('name')` names a path segment the route path doesn't declare. **Fix:** Remove the parameter, or add `{name}` to the route path.

### NEST1308

**Duplicate response status.** Two response declarations claim the same status for one operation. **Fix:** Remove or merge the duplicate response decorator so each status appears once.

### NEST1309

**Invalid response status.** A response status isn't a valid HTTP status — not an integer from 100 through 599, `default`, or `1XX` through `5XX` — or a response decorator isn't `@ApiResponse` or a recognized named helper. **Fix:** Use a real status code (or `1XX`–`5XX`, `default`), and use `@ApiResponse` or a supported named helper.

### NEST1310

**Primitive response metadata.** The response is a file, stream, `Observable`, or other primitive type without an explicit Swagger response, leaving nothing to build a schema from. **Fix:** Add an explicit Swagger response decorator with `content`, `schema`, or `type` describing that response.

### NEST1311

**Conflicting response status.** An explicit Swagger success status conflicts with Nest's actual runtime success status for the method — for example `@ApiOkResponse()` documenting `200` on a `@Post()`, which Nest runs as `201`. **Fix:** Add `@HttpCode(status)` to change Nest's runtime status to match, or change the Swagger response status to match Nest's runtime status.

### NEST1312

**Duplicate parameter.** The same parameter (name and location) is declared more than once for one operation. OpenAPI identifies a parameter by its name and location, so one operation cannot hold two, such as a flat field `limit` of a whole `@Query()` and a named model `@Query('limit')` on OpenAPI 3.1.2. Header names compare without letter case, so `X-Trace` and `x-trace` are one header. **Fix:** Remove the duplicate, or combine the fields into one contract.

### NEST1401

**Invalid info.** `info` of the docs job, or its `title` or `version` field, is missing, not an object, or not a non-empty string. **Fix:** Set `info` with a `title` and a `version` that are non-empty strings.

### NEST1403

**Invalid server.** A `servers` entry of the docs job doesn't match the OpenAPI Server Object shape. Cases:

- A non-object entry.
- An unsupported property.
- A missing or empty `url`.
- A `name` on OpenAPI 3.1.2, or the same `name` on two servers of OpenAPI 3.2.0.
- A `variables` entry whose `default` isn't a string included in its `enum`.

**Fix:**

- Shape each server as `{ url, description?, variables? }`, with a unique `name?` on OpenAPI 3.2.0 only.
- Make a variable's `default` one of its `enum` values.

### NEST1404

**Invalid security scheme.** A security scheme in `securitySchemes` of the docs job doesn't match its type's OpenAPI shape — an unsupported `type`, an unsupported property for that type, or an OAuth2 flow missing a required URL or `scopes`. **Fix:** Match the OpenAPI Security Scheme Object for the chosen `type` (`apiKey`, `http`, `mutualTLS`, `oauth2`, or `openIdConnect`).

### NEST1405

**Invalid security requirement.** A route's security requirement names a scheme that isn't in `securitySchemes` of the docs job, its scopes aren't an array of strings, or `@ApiSecurity()` doesn't resolve to a scheme name or a record of scheme scopes. **Fix:** Add the scheme to `securitySchemes`, or fix the `@ApiSecurity()` or security requirement shape.

### NEST1501

**No schema resolver.** The document builder needs a canonical schema for a type, but no `schemaResolver` was supplied in the build context. A `golem.yaml` job never causes this error, because the generator always supplies one. Only a tool that calls the builder without a `schemaResolver` sees it.

**Fix:**

- Pass a `schemaResolver`.
- Or generate through `@exprtlabs/golem-ts-openapi/generator`.

### NEST1502

**Non-portable schema.** A field's custom executable validation can't be expressed as a static OpenAPI schema keyword. This is a warning: generation continues without that rule. **Fix:** Document the constraint by hand in the API contract if a client needs to see it.

### NEST1503

**Conflicting schema metadata.** Static Swagger metadata — a `required` flag, a `schema`, or an `@ApiProperty()` option — contradicts the schema golem-ts-openapi derived from the TypeScript or IModel contract. **Fix:** Change the Swagger option, or the TypeScript type, so the two describe the same shape and requiredness.

### NEST1504

**Unsupported schema metadata.** A decorator option isn't a compile-time constant — it reads a variable, calls a function, or spreads a non-static value — or it names a schema in a way generation can't resolve, such as a `getSchemaPath()`, `refs()`, or `enumName` collision. **Fix:** Write the decorator's options inline as literal values, and give `getSchemaPath()` and `enumName` unique component names.

### NEST1505

**Unresolved schema reference.** The generated OpenAPI document has a `$ref` to a component schema that isn't present among the document's schemas. **Fix:** Make sure the referenced class, or `getSchemaPath()` name, is used by (or explicitly referenced from) a controller route.

## Route evaluation (RUNT)

### RUNT2101

**Unsupported route expression.** Golem cannot fold a route path or version in a controller decorator to a string or an array of strings at generation time. It folds string literals, `+` and template strings, constants, and helpers with a single `return` statement. It stops at a value that is not constant, a helper with more than one statement or a rest parameter, a call with the wrong number of arguments, or a helper that calls itself or nests more than 64 calls. **Fix:** Write the path as a string literal, an array of string literals, or a helper that returns one value, as in [route helpers](/reference/nestjs#route-helpers).

### RUNT2106

**Route result too large.** A route path or version folds to a value larger than the limit, 1 MiB when written as JSON. **Fix:**

- Use a shorter path or version value.
- Or raise `maxResultBytes` in the [docs job](/reference/config#ts-openapi-block) of `golem.yaml`.

## Model generator (RUNM)

### RUNM1001

**Missing fields type.** `IModel` has no type argument for its fields. **Fix:** Give it one, such as `IModel<{ name: string }>`.

### RUNM1002

**Unexported model alias.** An `IModel` or `IObject` type alias isn't exported. **Fix:** Export the type alias.

### RUNM1003

**Unsupported TypeScript type.** A model or field type isn't one of the shapes this generator can convert — none of the recognized primitive, literal, array, tuple, object, or union forms. The message names the type and the field. A model with validation off generates for such a type. Validation is off when the model sets `{ validation: false }`, or when the model sets nothing and `golem.yaml` turns it off. **Fix:** Replace it with a supported shape, such as a plain object, array, primitive, or named model reference, or set `{ validation: false }` on the model.

### RUNM1004

**Type that golem cannot represent.** One of these:

- A model, or one of its fields, resolves to a type with call or construct signatures: a function or a class-instance shape rather than plain data. With validation on, generation stops. A model with validation off generates, and the model's own `{ validation }` setting decides before the setting of `golem.yaml`.
- A model field is typed `Map`, `Set`, `ReadonlyMap` or `ReadonlySet`. The message names the type. This holds with validation off too.
- With validation on, an object is keyed by a template literal type whose keys golem cannot state as one pattern, such as `` `${number}` ``, `` `${string}_${number}` `` or `Uppercase<string>`. Only holes of type `string`, such as `` `id_${string}` ``, are stated.
- With validation on, a field is typed by a template literal type with a hole that golem cannot state as a pattern, such as `` `id-${number}` `` or `` `id-${Uppercase<string>}` ``. Only holes of type `string` are stated: the field then accepts only the strings that match the template.
- An object has two or more index signatures keyed by template literal types, such as `` `a_${string}` `` and `` `n_${string}` ``, whose value types differ, or one such signature beside a plain `string` index signature of another value type. One value type describes every extra key. This holds with validation off too.

**Fix:**

- Replace a function or class shape with a plain object, array, or primitive, or set `{ validation: false }` on the model.
- Replace a `Map` with a `Record<string, V>` and a `Set` with an array.
- Key the object by `string` holes only, such as `` Record<`id_${string}`, V> ``, or by `string`.
- Type the field by a template literal type with `string` holes only, such as `` `id-${string}` ``, or by `string`.
- Give the index signatures one value type.

### RUNM1005

**Duplicate generated model name.** Two `IModel`/`IObject` declarations in the same model source produce the same generated name, or two models of one model source get the same OpenAPI component name, from `@ApiSchema({ name })` or a class name. Two models of one name with different schemas in files or folders whose names differ only in characters that a component name cannot hold, such as `a-b.ts` and `a_b.ts`, also stop here, and the message names both files.

**Fix:**

- Rename one of the declarations.
- For a component name, give one class another `@ApiSchema({ name })`, move it to another file, or rename a file or folder.

### RUNM1011

**Field contains any or unknown.** A field's type includes `any` or `unknown`, and the model doesn't allow it. The check includes the parameter of a `TSerde` deserializer. **Fix:** Replace it with a concrete type, or allow it with `{ allowAny: true }` as `IModel`'s second type argument, or `allowAny: true` in `golem.yaml`.

### RUNM1021

**Unsupported tuple rest element.** One of these:

- A tuple's rest element isn't a concrete array type, or is an unresolved generic variadic.
- With validation on, a tuple has fixed elements after its rest element, such as `[string, ...number[], boolean]` or `[...number[], boolean]`. A JSON Schema cannot state a fixed element after a rest element, so the check would accept the items out of order. With validation off, such a tuple generates and converts its items by position.

**Fix:**

- Give the rest element a concrete array type.
- Move the fixed elements before the rest element, as in `[string, boolean, ...number[]]`, or set `{ validation: false }` on the model.

### RUNM1030

**Ambiguous generated-model union.** A union that mixes a generated OpenAPI model with other alternatives can't be told apart reliably. Cases:

- It has more than one generated-model alternative.
- An alternative is `any`, `unknown`, an intersection, or an array. A union with a declared `Discriminator` tag can hold an array.

**Fix:**

- Keep one generated-model alternative.
- Use a primitive alongside it, or tag the union and name the generated model as the default: `Discriminator<'kind', Money>`.
- Remove the `any`, `unknown` or intersection alternative.

### RUNM1040

**Unresolvable tag function.** `TValidation`'s predicate, or `TSerde`'s `serialize`/`deserialize` argument, names a function that golem cannot use. Cases:

- The checker can't resolve the declaration.
- The resolved function isn't exported.
- Two functions in one field share one function type, such as two consts typed by the same alias, or `const b: typeof a`, so golem cannot tell which one the tag names.
- The tag reaches the field through a type that golem cannot read back to the `typeof` that wrote it. **Fix:** write the tag on the field itself.
- The field reaches a function tag through a value whose type golem infers, such as `const held = tagged()`, the return of a function, a property of an object, a class member with no type annotation or a class getter, and golem would have to guess which function of that type the tag names. This also holds when a conditional type (`T extends { held: infer V } ? V : never`) or a mapped type with an `as` clause reads the value, and when a class extends a base that a call returns (`class Sub extends mixin(Base)`). **Fix:** give the value a type annotation that writes the tag, or write the tag on the field itself.
- Two functions of one type are written in tags of the program, or any tag of the program names its function with something other than a direct `typeof` (a type parameter, an indexed access such as `T['f']`, or an alias), and the field reaches a tag through a generic type or a generic tag alias (`type Checked<F> = string & TValidation<F>`). Golem reads everything the field reaches, and it stops at a type parameter that the field does not bind, at a value with an inferred type, and at a tag whose function is not written after `typeof`. The message names that place and the functions. A function that another file writes in a tag can cause this. **Fix:** write the tag on the field itself, with `typeof` and the function.

**Fix:**

- Point the tag at an exported function.
- When two functions share a type, declare one with `function` or give it its own type.

### RUNM1041

**Invalid TValidation argument.** `TValidation`'s type argument isn't `typeof` an exported synchronous predicate. **Fix:** Pass `typeof yourPredicate`, where `yourPredicate` is exported and synchronous.

### RUNM1042

**Invalid TSerde arguments.** `TSerde` is missing its `serialize` or `deserialize` type argument, or one of them isn't `typeof` a function. Two different `TSerde` pairs on one value also stop here. **Fix:** Pass `typeof serialize` and `typeof deserialize` for both arguments, and tag a value with one pair only.

### RUNM1043

**Invalid constraint argument.** A constraint tag's type argument doesn't match what that tag needs:

- A finite numeric literal for `Minimum`, `Maximum`, `MultipleOf` and similar tags.
- A non-negative integer for length and count tags.
- A positive number for `MultipleOf`.
- A representable schema type for `Contains`, `PropertyNames`, `AdditionalProperties`, and the other schema-valued tags.

**Fix:** Give the tag the literal or schema shape its reference describes.

### RUNM1044

**Invalid string or pattern argument.** A tag needing a string literal (`Format`, `DependentRequired`'s keys) got something else, or `Pattern`'s argument isn't a valid Unicode regular expression. **Fix:** Pass a string literal, or a pattern `new RegExp(pattern, 'u')` accepts.

### RUNM1045

**Unintersected tag.** A constraint, `TValidation`, or `TSerde` tag appears on its own instead of intersected with a model value type, or inside a hole of a template literal type that types a field or keys an object, such as `` `id-${string & MinLength<3>}` `` or `` Record<`id_${string & MinLength<3>}`, Date> ``: a hole is a part of the value, so no tag checks it. This holds with validation off too. **Fix:** Intersect the tag with the field's type, such as `string & MinLength<1>` or `` `id-${string}` & MinLength<3> ``.

### RUNM1046

**Invalid tag function signature.** `TValidation`'s predicate, `TSerde`'s `serialize`, or `TSerde`'s `deserialize` isn't a single callable function, or doesn't accept exactly one required parameter. **Fix:** Give the function exactly one required parameter and no overloads.

### RUNM1047

**Asynchronous tag function.** `TValidation`'s predicate, or `TSerde`'s `serialize`/`deserialize`, returns a thenable. **Fix:** Make the function synchronous.

### RUNM1048

**Invalid validation return type.** `TValidation`'s predicate doesn't return `boolean`, `string`, or a union of the two. **Fix:** Return `boolean` or `string` (or a union of them) synchronously.

### RUNM1049

**Incompatible serde type.** A `TSerde` binding's `serialize` parameter, `serialize` result, or `deserialize` result isn't assignable to the type it needs to match against the field. **Fix:** Change the `serialize`/`deserialize` signatures, or the field's type, so they agree.

### RUNM1050

**Incompatible validation parameter.** A `TValidation` predicate's parameter type isn't assignable from the field's type. **Fix:** Widen the predicate's parameter type, or narrow the field's type, so the predicate accepts it.

### RUNM1051

**Incompatible constraint.** A constraint does not fit the value that it tags. Cases:

- `MinContains`/`MaxContains` appears without a `Contains` constraint on the same value.
- A constraint's family (number, string, array, or object) doesn't match the type it tags.
- A `Discriminator` tag is on a value that is no union of two or more object types.
- A `Discriminator<'kind', Default>` names a `Default` that is not a variant of the union.
- The `Default` variant has the `kind` property itself.
- The `Default` is no object. A scalar, array or `null` variant is chosen by its JSON type and needs no default.
- A union carries two different `Discriminator` keys. A union has one tag key.

**Fix:**

- Add a `Contains` constraint alongside `MinContains`/`MaxContains`, or apply the constraint to a value of the matching type.
- Put `Discriminator` on a union of two or more object types, or remove it.
- Name an object variant of the union as the `Default`, and take the key out of that variant.

### RUNM1052

**IModel fields type is not an object type.** `IModel`'s or `IObject`'s fields type is a union, an array, a tuple, a `Date`, a Temporal class, a function, a scalar, or an intersection with one of these, such as `IModel<TEmail | TPhone>` or `IModel<string[]>`. The message names what it found.

**Fix:**

- Declare the fields in an object type.
- Put the union, array or scalar in a named field, or declare separate models.

### RUNM1053

**Unnamed nested IModel.** A field's type traces to an `IModel`/`IObject` definition that isn't a named, exported declaration, such as `IObject<{ text: string }>` written inside a union. The message gives the position of that definition and shows its text. **Fix:** Give the nested model its own named, exported type alias.

### RUNM1054

**Ambiguous model identity.** More than one model specification structurally matches a composed field type, and the type isn't a union. **Fix:** Reference one model explicitly instead of relying on structural matching.

### RUNM1055

**Lossy derived type.** A derived type built with `Pick`, `Omit`, or `Partial` would discard the source model's whole-object constraints, validation, or custom serde. **Fix:** Declare an explicit contract for the derived shape instead of deriving one from the whole model.

### RUNM1056

**Unresolvable recursive type.** A type refers back to itself, and golem cannot give the cycle a name. A recursive type gets its name from its interface, class or type alias, so the cycle needs one of them.

**Fix:**

- Declare the recursive shape as a named interface, class or type alias, for example `type Tree = { children: Tree[] }`.
- Or declare it as a named model.

### RUNM1057

**Generic IModel declaration.** An `IModel`/`IObject` type alias declares its own type parameters. **Fix:** Put generic wrappers outside `IModel`, and instantiate them in a concrete, non-generic model declaration.

### RUNM1058

**Unresolved contract type.** A field has TypeScript's internal error type, because golem could not resolve a declaration or an import. The message adds the first TypeScript error at that position, such as `(TS2304: Cannot find name 'strin'.)`, when there is one. Golem reports this code in these cases:

- The fields type of an `IModel` or `IObject` cannot be resolved, such as `IModel<Missing>` with a broken import.
- A `Pick` names a member that its source type does not declare.
- A model is defined by a mapped type over its own class, such as `IModel<{ [K in keyof Customer]: Customer[K] }>` where `Customer` extends `model<TCustomer>()`. The base depends on the model itself, so the type has no members.

**Fix:**

- Fix the declaration, the import, or the key, then generate again.
- For a model over its own class, declare the fields in the model.

### RUNM1059

**Generated type name clash.** Two different inline types derive the same generated name, such as `Omit<TMerchant, 'id'>` over two unrelated `TMerchant` types, or an inline type whose derived name is also the name of a model. The message lists both places. **Fix:** Declare a named type alias, for example `type TBillingMerchant = Omit<TMerchant, 'id'>`, and use it in the field.

A recursive interface, class or type alias never gives this error. It takes its declared name. A copy with the same shape, such as one `Node` declared in two files, shares one schema and the plain name.

A type of another shape gets a longer name when another type already holds the plain name. Golem takes the first free name of these:

- the type arguments of a generic instance: `Page<number>` becomes `PageNumber`, and `Page<string[]>` becomes `PageStringArray`;
- the file name: `Node` in `b.model.ts` becomes `NodeB`;
- both together: `PageNumberB`;
- a number: `NodeB2`.

The type that keeps the plain name is the one read first: the model source files in path order, then the models of a file in declaration order.

### RUNM1060

**Codec not exported by its package.** A `TSerde` or `TValidation` function, or a `TSerde` class, lives in another package, and the `exports` field in that package's `package.json` has no entry that reaches its file. The message names the function, the package and the file. **Fix:** Add an `exports` entry for that file to the package.

### RUNM1061

**Function reference through a type parameter.** A `TSerde` or `TValidation` inside a type alias receives its function through the alias's type parameter. **Fix:** Write `typeof` an exported function directly in the alias.

### RUNM1062

**Repeated tag in a generic alias.** A type alias holds more than one tag of the same kind, and one of them depends on a type parameter. **Fix:** Keep one tag of that kind in the alias, and add the other where you use the alias.

### RUNM1063

**Class cannot be imported.** A `TSerde` field holds a class that generated code cannot import and name. The message names the class and the file. Cases:

- An anonymous class.
- A class that its module doesn't export.
- A generic class with a type parameter that has no default.
- A class declared inside `declare module "name"`.

**Fix:**

- Name the class and export it from a module file.
- Or declare a non-generic subclass such as `class StringBox extends Box<string> {}` and use that.
- A class exported under another name or as the default export needs no change.

### RUNM1064

**Tag hidden behind another alias.** A type alias passes its type parameter to a tag through a second alias, such as `type Inner<N extends number> = MaxLength<N>` used in `type V<N extends number> = string & Inner<N>`. The generator can't find the tag on the instantiated type.

**Fix:** Write the tag directly in the alias that declares the type parameter.

### RUNM1065

**Codec, predicate or class declared in a model file.** A `TSerde` or `TValidation` function, or the class of a `TSerde` field, is declared in a `*.model.ts` or `*.models.ts` file. The two files import each other:

- Generated code in `.golem/models/` imports the function, or the class for its instance check.
- The build rewrite adds a side-effect import of that generated file to the model file.

When the generated file loads first, the model class isn't initialized yet and start-up fails.

**Fix:**

- Move the function or class to its own module and export it there.
- Import it into the model file.

### RUNM1066

**Serde type argument is not a type name.** A call to `stringify`, `parse`, `validate`, `assertValue`, `toWireFormat` or `fromWireFormat` has a type argument that is not a single type name or `typeof` expression, such as `parse<TPayment | null>(text)`, `parse<Array<TPayment>>(text)` or `parse<TPayment, TMoney>(text)`. The message names the function and the position of the call, and `golem check` and every build tool report it.

**Fix:**

- Pass one model type alias, one model class, or `typeof` an exported codec.
- Declare a named model for a union or generic.

### RUNM1067

**Serde type argument has no codec.** The type argument of a serde call names something that is no model. The message shows the call, such as `parse<T> has no unique codec id`. The type argument can be:

- A type parameter.
- A type that no `IModel` or `IObject` declares.
- A name that several models share.

When the generated file of the model is missing, the message adds that file and says to wait for `golem generate` or `golem watch` to write it.

**Fix:**

- Name an exported `IModel` or `IObject` alias.
- Inside a generic function, take the codec as a parameter instead of a type parameter. Golem rewrites a call only where the model is known when it generates.

### RUNM1068

**Reserved name in a rewritten file.** A file that holds a serde call or a model class uses an identifier that starts with `__golem_`, which golem reserves for the imports it adds to that file, so a local with that name would capture the rewritten call. The message names the identifier. **Fix:** Rename the identifier.

### RUNM1069

**Class imported from two modules.** A file holds `parse` or `fromWireFormat` calls whose type arguments are type-only imports of two classes with the same exported name from different modules. golem imports each of them by name for the call, and a name has one module.

**Fix:**

- Import one of the classes as a value.
- Or give the two classes different names.

### RUNM1070

**Symbol-keyed property.** A model, a nested object of a model, or the type of a controller parameter has a property whose key is a symbol, such as `[sym]: string`. JSON cannot carry a symbol key. The message names the model or the type and the key.

**Fix:**

- Use a string key.
- Or remove the property.

### RUNM1071

**Nest parameter type has no codec.** A `@Body()`, `@Query()` or whole `@Headers()` parameter's type is a model (an `IModel` or `IObject` alias, or a class that extends `model<T>()`), but golem finds no single generated model for it.

The message shows the decorator and the type, such as `@Body() type Payment has no unique codec id; run golem generate`. Two causes are possible:

- The model is new and `golem generate` has not run since.
- Two models in different files share the name, and the type is not one of them.

**Fix:**

- Run `golem generate`.
- If the error stays, type the parameter with the exported `IModel` or `IObject` alias or the model class, imported from the file that declares it.

### RUNM1074

**Model declared in a file that is not a model file.** A model field, or a `stringify`, `parse`, `validate`, `assertValue`, `toWireFormat` or `fromWireFormat` call, names an `IModel` or `IObject` alias that sits in a file whose name does not end in one of the `model.suffixes`.

Golem reads a model from a model file only. A shared folder or an installed package declares its models in model files too, such as `customer.model.ts` or `customer.model.d.ts` ([shared folder](/guide/shared-models)). The message names the alias as `file#export`. When no job of the `golem.yaml` reads model files, the message says so, and no file name ends in a model suffix that golem reads.

**Fix:**

- Move the alias into a file whose name ends in a model suffix.
- Or add the `model` block, so a job reads model files.

### RUNM1075

**`model.sources` entry outside the golem.yaml folder.** An entry of `model.sources` has a real path outside the folder of `golem.yaml`. A link to a file outside the folder counts as that file. The `model` block generates only files inside that folder, so loading stops before it generates. The message names the entry and the folder.

**Fix:**

- Remove the entry.
- Or move the file into the folder of `golem.yaml`.
- Or move `golem.yaml` to a folder that holds the file.

### RUNM1076

**Golem ignores a file in a shared package.** A shared package declares models and holds no `golem.yaml` and no generated file. This code reports a shared model file that declares a model and has one of these:

- A `golem.yaml` in its package folder, or in a folder between the file and its package folder.
- A generated file beside it: `*.generated.ts`, `*.generated.js` or `*.generated.d.ts`.

Golem does not read the `golem.yaml` and does not use the generated file. The app uses its own generated file in `model.output`. This is a warning: generation continues.

The message names the file, and golem writes it once for each run. When the `golem.yaml` configures another app that generates the same model file, the message tells you to move the model into a shared package that holds no `golem.yaml`.

**Fix:**

- Delete the file.
- Or move the model into a shared package.

### RUNM1077

**`model` block below another `model` block.** A `golem.yaml` with a `model` block lies below the folder of another `golem.yaml` that has a `model` block, in a folder with model files. Both blocks would write the generated files of those model files, so `golem generate` and `golem check` stop.

The message names each nested `golem.yaml`.

**Fix:**

- Remove the `model` block from the nested `golem.yaml`.
- Or move its folder out of the folder of the other `golem.yaml`.

### RUNM1078

**Two shared model files have one generated file.** Each app writes the generated file of a shared model file in `model.output`, at `<package name>/<path of the file in the package>.generated.ts`. Generation stops when two shared model files would write one file:

- They are in different folders.
- They have the same package name.
- They have the same path in the package.

The message names both model files and the path.

**Fix:**

- Rename one model file.
- Or move it into a package folder with another name.

### RUNM1079

**Serde function used as a value or as an optional call.** A `stringify`, `parse`, `validate`, `assertValue`, `toWireFormat` or `fromWireFormat` with type arguments is not the callee of a plain call. Examples:

- `const decode = parse<TPayment>`
- `texts.map(parse<TPayment>)`
- `parse?.<TPayment>(text)`

Golem rewrites a call only, so this code stays as you wrote it and throws when it runs. The message names the function, the form, and the position. `golem build`, `golem check` and every build tool report it. The [ESLint rule](/guide/build#lint) reports it too.

**Fix:**

- Call the function directly with its type arguments, such as `parse<TPayment>(text)`.
- To pass it as a value, write an arrow function: `texts.map((text) => parse<TPayment>(text))`.

The code also covers a `parse` or `fromWireFormat` call of a model class with a spread argument in the first or second place, such as `parse<Payment>(...args)`. Golem cannot place the `construct` option there. Pass the text and the options as separate arguments: `parse<Payment>(text, options)`.

### RUNM1080

**Object union with no declared tag.** A model has a union of two or more object variants (object types, models, `IObject` types, SDK types or records) and the union has no `Discriminator` tag. Golem never looks for a tag in the variants, and it does not try the variants in turn, so generation stops. This holds at every position (a field, an optional field, an array item, a record value, a tuple item) and also when no variant needs a conversion. The message names the model file, the union and its variants.

**Fix:**

- Add the tag to the union: `(TCat | TDog) & Discriminator<'kind'>`. Import `Discriminator` from `@exprtlabs/golem/tags`.
- Give each variant a required property with that key and a literal type that differs between variants, such as `kind: 'cat'` and `kind: 'dog'`. A tag may be a union of literals when the values do not overlap.
- For an SDK type that has no such property, name it as the default: `Discriminator<'kind', Money>`.

### RUNM1081

**Body or query parameter that `NestModelInterceptor` rejects.** Two kinds of fault have this code. The first is a `@Body()` or `@Query()` parameter whose type is no model. The second is a combination of the `@Body()` and `@Query()` parameters of one handler that the interceptor cannot convert.

**A type that is not a model.** A `@Body()` or `@Query()` parameter has a type that is no `IModel` or `IObject` and no class that extends `model<T>()`. The parameter can be whole or one field, such as `@Body('name')` or `@Query('page')`.

The type can be:

- A plain interface or a plain class.
- An inline object type.
- A primitive, or an array of arrays.
- A union with a member that is no model.
- A union of models with no `Discriminator` tag. The message names the tag to add.
- A union of models in which a member has no required literal property with the declared key, or two members share a value of it.
- A union whose tag is written through an alias of the tag, such as `(TCat | TDog) & Kind`. Golem reads the tag where it is written on the union, on an alias of the whole tagged union, or on a generic wrapper such as `Tagged<TCat | TDog>`.
- A union of models with a default variant, such as `Discriminator<'kind', TDefault>`. `NestModelInterceptor` picks no default.
- An array of a union of models, or a union in a one-field parameter such as `@Body('shape')`. Golem converts a union of models as a whole parameter only.

[`NestModelInterceptor`](/guide/nestjs-requests#what-happens-to-a-request) throws on such a parameter and Nest answers HTTP 500. The message shows the type and the decorator, such as `NoteInput is not a golem model, and NestModelInterceptor answers HTTP 500 for a @Body() parameter of that type`, and the position of the type.

**Parameters of one handler that do not work together.** The message names the parameters and the position is the parameter that breaks the rule. For a whole and a one-field parameter, or for two parameters that read the same value, this is the later one. Each parameter that breaks a rule has its own report. These cases have the code:

- **One-field model that is optional.** A parameter such as `@Body('payment') payment?: TPayment` or `@Query('filter') filter?: TFilter` has `?` or a default value. The interceptor reads the field as a model, so a request that omits the field gets HTTP 400. This holds for an array of models too. A whole `@Body()` with `?` or a default value has the same fault: a request without a body gets HTTP 400. A whole `@Query()` with `?` is valid, because a query is always an object.
- **Whole parameter and one-field parameter of one source.** A handler has a whole `@Body()` and a one-field `@Body('payment')`, or a whole `@Query()` and a one-field `@Query('filter')`. The whole conversion replaces the value that the field reads. The interceptor throws a `TypeError`, and Nest answers HTTP 500 for every request.
- **Parameters that read the same value with different models.** A handler has two whole `@Body()` parameters, two whole `@Query()` parameters, or two parameters with one field name, of different model types or array forms. The interceptor throws a `TypeError`, and Nest answers HTTP 500 for every request. Parameters with the same model type are valid.
- **Whole `@Query()` that is an array.** A whole `@Query()` parameter such as `filters: TFilter[]`. A query is an object, so the interceptor throws a `TypeError`, and Nest answers HTTP 500 for every request.

A parameter of another kind, such as `@Body()` with `@Query()`, or two one-field parameters with different names, does not conflict.

These checks run only when the `ts-openapi` block of `golem.yaml` holds the [`nest` extension](/reference/config#nest-extension). What golem does depends on its `nonModelInputs` option:

- By default this is an error. `golem build`, `golem check`, the Vite plugin, the esbuild plugin and the Node loader stop before a request arrives.
- With `nonModelInputs: warn` it is a warning, and generation continues. `golem build` and `golem check` print it, and the message ends with `Generation continues, because golem.yaml sets nonModelInputs: warn.` The plugins and the loader print nothing.

**Fix:**

- Declare the input as an `IModel` or `IObject`, or bind one field whose type is a model, such as `@Body('address') address: Address`. For a union, add `& Discriminator<'kind'>` to it, give each model a required literal field such as `kind: 'circle'`, and use the union as a whole parameter. Take the default variant out of the tag, or bind one model.
- Make an optional one-field parameter required, or declare the field as optional inside a whole model.
- For a whole and a one-field parameter, declare the whole input as one model, or use one-field parameters only.
- Give parameters that read the same value one model type, or declare one parameter.
- Declare a whole `@Query()` as one model, not as an array.
- An app that handles these parameters with its own interceptor sets `nonModelInputs: warn` on the `nest` extension.

### RUNM1082

**Union that golem cannot convert.** A model field is a union that needs a conversion, such as a `Date` or a `TSerde` value, and the JSON value cannot tell which variant it is. Examples:

- Two scalar variants where one converts.
- A model reference that is no object.
- A `TSerde` value beside tagged objects whose JSON form is an object or an array, such as a `URL` written as `{ href: string }`.
- A variant of a tagged union (`Discriminator`) that has a `TSerde` whose JSON form is a scalar or an array. The wire value holds no tag, so golem cannot dispatch it. The message names the variant.

Golem does not try the variants in turn, so generation stops. The message names the model file and lists the variants. An object union with no declared tag has its own code, [RUNM1080](#runm1080).

One case is allowed: a `TSerde` value whose JSON form is a scalar, such as a `URL` written as a string, can sit beside tagged objects.

**Fix:**

- Give the field one variant that needs a conversion.
- Or make the variants objects that declare a required literal tag with `Discriminator<'kind'>`.
- Or declare the whole value with one `TSerde` pair.

### RUNM1083

**Generic type that expands without end.** A generic interface, class or type alias holds itself with other type arguments on each level, such as `interface Box<T> { next?: Box<Box<T>> }`. Each level is a new type, so no finite schema describes it. The message names the generic type.

- Golem stops when the 101st open instance of one generic declaration starts. This bound is golem's own.
- Arrays, tuples and library types do not count.

**Fix:**

- Pass the same type arguments back, such as `next?: Box<T>`.
- Or end the nesting with a named type.

### RUNM1084

**A controller reaches a later job's output.** A type of a controller reaches a file that a later job of the same `golem.yaml` writes, or a model file that imports one. The later jobs are the SDK jobs, which write the SDK directory, and the docs jobs after this one, which write their document. Golem runs the jobs in the order that their reads and writes give ([job order](/reference/config#job-order)), so the docs job cannot read that file. Any reach counts: the model itself, an array or a union of it, a `Pick` of it that keeps no field of the SDK type, a model that holds it, and an SDK type that the controller imports. The message names the file.

Golem reads relative imports (`./sdk/index.js`) for this rule, and reads them the same way whether or not the SDK exists yet. A model file that imports a later output, directly or through the files it imports, is left out of the docs job. Its models are generated by the models job after the file exists. An import by package name or by a `paths` alias stops with [RUNM1058](#runm1058) until the file exists.

**Fix:**

- Move the model out of the controllers root, so that no controller reaches it.
- Or do not import a later job's output from a model that the docs job reads.

### RUNM1085

**Date, Temporal class or bigint combined with an object type.** A field is an intersection of a `Date`, a Temporal class or a `bigint` with an object type or a model, such as `Date & TAddress`, `Temporal.Instant & TAddress`, `{ x: Date } & { x: TAddress }` or an optional form of these. An intersection is AND, and no value is both a `Date` and an object, so the field has no valid value. A phantom brand, such as `Date & { readonly __brand: 'Timestamp' }`, is no object. A field with a `TSerde` pair converts as one value and is not checked. The message names the field and the class or scalar.

**Fix:**

- Keep one of the two types.
- Or move the object into its own field.
- For a `bigint`, declare it with a `TSerde` pair and no object.

### RUNM1086

**Map or Set in a controller type.** A DTO field, a body, a parameter or a response is typed `Map`, `Set`, `ReadonlyMap` or `ReadonlySet`, and no `@ApiProperty` states its schema. JSON writes a `Map` or a `Set` as `{}`, so the type says nothing about the value a client receives. The message names the type and the field.

**Fix:**

- Use a `Record<string, V>` for a `Map` and an array for a `Set`.
- Or state the schema on the field with `@ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })`. A `type`, a `schema` or `additionalProperties` in the options counts. Golem then writes that schema and no property of the `Map`. A `Map` nested in an inline object or an array has no decorator to carry a schema, so it always stops.

### RUNM1087

**Union variant without the declared tag.** A model union carries `Discriminator<'kind'>`, and an object variant has no required property `kind` with a literal type (or a union of literals), or two variants share a `kind` value. A scalar, an array, a tuple or `null` beside the objects needs no key. The message names the variant and the key, and for a shared value both variants and the value.

**Fix:**

- Give each variant a required property with the declared key and a literal type, such as `kind: 'email'` and `kind: 'phone'`.
- Keep the values different between variants. A tag may be a union of literals when the values do not overlap.
- Or change the key in `Discriminator<'kind'>` to a property that every variant has.
- Or name the one variant that has no tag as the default: `(Money | { kind: 'other' }) & Discriminator<'kind', Money>`. Only the default may lack the key.

### RUNM1088

**Imported name has the form of a generated local.** A `TValidation` function is exported under a name made of a `$`, one lowercase letter and digits, such as `$v0` or `$k`. golem uses that form for the locals of the functions it generates, so it cannot import a name of that form. The message names the function and the name.

**Fix:** Rename the export, or export it under another name as well.

### RUNM1089

**Model option is invalid or above the project.** The `validation` option of a model is none of `true`, `false` and `'sanity'`, or it is above the validation level of the project. The order is `false` < `'sanity'` < `true`. A model may lower the level of its project, never raise it. The `exact` or `allowAny` option of a model is a wide `boolean`, or another type that is no `true` or `false`. An optional property, such as `exact?: false`, counts as its literal. `TSerde`'s optional third options argument also stops with `RUNM1089` when it is not an object literal type, contains an index signature or an unknown key, or sets `skipStringGuard` to a non-literal type such as wide `boolean`. For a model above its project, the message names the model, its level and the project level. For another value, it names the model, the option and the allowed values.

**Fix:** Set `validation` to `true`, `false` or `'sanity'`, at or below the project level, or raise `validation` in `golem.yaml`. Set `exact` and `allowAny` to `true` or `false`, or leave them out. For `TSerde` options, pass an object literal type containing only `skipStringGuard: true` or `skipStringGuard: false`, or omit the third type argument.

### RUNM1091

**Two rewrites edit the same text.** An edit of an extension covers text that an edit of golem or of another extension covers. Golem does not pick one, so the build stops. The message names the extension, its package and both ranges.

**Fix:**

- Edit text that no other rewrite covers.
- Or turn off one of the extensions in the `extensions:` list of its block.

### RUNM1092

**Uppercase field in a `@Headers()` model.** A field of the model of a whole `@Headers()` parameter has an uppercase letter, such as `xRequestId`. Node lowercases the name of each header, and golem matches field names exactly, so no request carries that field. The message names the field and the lowercase name to use. This is always an error. The `nonModelInputs` option does not change it.

**Fix:** Rename the field to lowercase, such as `'x-request-id'` or `xrequestid`, as the [header model rules](/guide/nestjs-requests#header-models) say.

### RUNM1093

**Duplicate model declaration name with `model.issueMessages`.** Two compiled `IModel` or `IObject` declarations in different files share the same name while [`model.issueMessages`](/reference/config#issue-messages) is enabled. Field translation keys use `<Declaration>.<field>.<code>`, so two declarations with one name would collide in the scan file. The message names both source files.

**Fix:** Rename one of the model declarations so every compiled model has a unique name.

### RUNM1094

**Invalid `model.stringGuard` target or signature.** Generation or `golem build` could not use the predicate configured in [`model.stringGuard`](/reference/config#string-guard). Cases:

- The module specifier cannot be resolved from the project.
- The named export is missing from the resolved module, or is not a single callable synchronous function accepting a `string` (at most one required parameter) and returning `boolean | string`.
- A relative guard file resolves to a declaration file (`.d.ts`) or lies outside the emitted TypeScript sources included by `tsconfig`.

**Fix:**

- Check that the module specifier resolves from `golem.yaml` and exports the named function.
- Give the exported guard a single synchronous call signature accepting `string` (with at most one required parameter) and returning `boolean | string`.
- Move a relative guard module inside the emitted TypeScript sources included by `tsconfig`, or reference it through an installed package specifier.

### RUNM1095

**Union of `string` and a `TSerde`-tagged string collapses to `string`.** A field or type alias writes a union such as `string | SafeHtml` where one branch is plain `string` and another is a `string & TSerde<...>` subtype. TypeScript collapses that union to `string`, erasing the `TSerde` codec and any `{ skipStringGuard: true }` option.

**Fix:** Use the `TSerde` type directly (for example `SafeHtml` or `SafeHtml | null`) instead of unioning it with plain `string`.

### RUNM1096

**Anonymous default-exported Runic controller.** A file declares `export default class` with `@Controller()` or Runic model inputs/returns, so the `runic` extension cannot emit a named `registerRunicRouteCodec(ControllerName, ...)` call.

**Fix:** Give the controller class a name (for example `export default class OrdersController`).

### GOLEM_SDK_JOB_MISSING

**SDK in mode golem with no SDK job.** The models job finds an SDK whose `model-manifest.json` says `mode: golem`. No SDK job of mode `golem` in this `golem.yaml` writes the folder of that SDK. The models job has no codecs file to name for the SDK, so generation stops. The message names the manifest.

**Fix:**

- Set the SDK to mode `standalone`, and generate it again.
- Or add the SDK job to the `sdks` list of the `openapi-ts` block of this `golem.yaml` with `mode: golem`.

## Validators (VALIDATE)

The validator compiler writes the checks that generated models and SDKs run. Its messages name the document, the schema and the JSON pointer of the keyword it rejects, such as `orders.yaml: schema "Order" at /properties/total/pattern: ...`. An error stops generation before any validator is written; a warning lets generation continue, as its entry notes.

### VALIDATE_INVALID_PATTERN

**Invalid regular expression.** A `pattern` keyword, or a key of `patternProperties`, is not a valid regular expression. golem reads each one as a JavaScript expression with the `u` flag:

- `\p{L}` is valid.
- An unterminated `[`, a lone `{` and a `\-` outside a character class are not valid.

The message shows the pattern and the reason JavaScript gives.

**Fix:** Correct the expression so that `new RegExp(pattern, 'u')` accepts it.

### VALIDATE_REF_CYCLE

**Reference cycle.** A `$ref`, or a chain of schemas that apply to the same value, leads back to itself without reading any property or item of the value, so a check could never finish.

A cycle that goes through a property or an item, such as a tree whose `children` are trees, is fine. The message points at the first `$ref` on the cycle, or at the step that closes the cycle when it has no `$ref`.

**Fix:**

- Break the cycle.
- Or make the schema read a property or an item before it refers back to itself.

### VALIDATE_UNKNOWN_FORMAT

**Format golem does not check.** A `format` keyword names a format that golem does not implement. The formats that golem checks are listed in [validation profiles](/reference/config#validation-profiles). The message names the place that declares the format, such as `schemas/money.json#/properties/amount/format`, and the generator reports it once however many operations use the schema.

- By default this is an error and generation stops.
- With `unknownFormats: warn` in [golem.yaml](/reference/config#root-keys) it is a warning. Generation continues, and values are not checked against that format.

**Fix:**

- Use an implemented format.
- Or remove the `format` keyword and state the rule with `pattern`.
- To keep the format and skip its check, set `unknownFormats: warn`.

### VALIDATE_UNKNOWN_VALIDATION

**Validation function not found.** A model uses a validation function (a `TValidation` predicate) that generation could not find. The message shows the function's identifier. **Fix:** Export that function from a source file that the generator job reads, then run `golem generate` again. The predicate must also meet the rules in [RUNM1040](#runm1040).

### VALIDATE_UNRESOLVED_REF

**Reference that does not resolve.** A `$ref` points at a schema that the document does not hold, such as `#/$defs/missing` or an identifier that no schema declares. The message shows the reference. **Fix:** Correct the pointer or the identifier, or add the schema it names.

### VALIDATE_UNSUPPORTED_KEYWORD

**Keyword golem does not support, or with an invalid value.** This code reports two cases:

- `$dynamicRef` or `$dynamicAnchor` in a schema. Dynamic references depend on the order in which a validator reaches a schema at run time, which golem's validators do not track, so ignoring them would accept data that the schema rejects.
- A keyword that golem writes into model schemas (`golemModelClass`, `golemModelInstance`, `exprtValidation`) with a value of the wrong shape. The message names the keyword and what it expects.

Annotation keywords and keywords that start with `x-` are ignored without a diagnostic.

**Fix:**

- Replace the dynamic reference with a `$ref` to a named schema.
- For a golem keyword, regenerate the schema with `golem generate` instead of editing it by hand.

## Client generator (OPENAPI)

### OPENAPI_BROWSER_COOKIE

**Browser-inaccessible cookie.** An operation has a `cookie` parameter, or uses a security scheme that's an API key sent through a cookie. Browsers don't let scripts set the `Cookie` header, so a client generated for the browser can't supply it there. This is a warning: generation continues.

**Fix:**

- Call this operation from a non-browser client.
- Or move the parameter or security scheme to a header or query location, if it must work from a browser.

### OPENAPI_COMPOSITION_CONVERSION_CONFLICT

**allOf members that convert one value in two ways.** The members of an `allOf` give one property, or the value itself, two conversions that read the same JSON type, such as `$ref` to two different models. No generated value can be both. Members that type the property as different JSON types, such as `format: date-time` and a `$ref` to a model, have no common value and follow [OPENAPI_COMPOSITION_PROPERTY_NEVER](#openapi-composition-property-never).

The message names the schema, and the property when the conflict is in one property.

**Fix:** Give that property, or the value, one schema in every member.

**A model beside a union that does not spread.** An `allOf` of a `$ref` model and a `oneOf`/`anyOf` becomes one merged object for each variant. This needs one union member whose variants are all objects. In these cases the model and the union have no merged value, and generation stops:

- The `allOf` has two union members.
- A variant is not an object.

**Fix:**

- Give the base and each variant a plain object schema.
- Put the variants in one `oneOf`/`anyOf`.

### OPENAPI_COMPOSITION_PROPERTY_NEVER

**allOf property that cannot hold a value.** An optional property of an `allOf` has no value that every member accepts. This is a warning: generation continues, and the property is typed `never`. Two causes are possible:

- A member with `additionalProperties: false` judges each name that its own `properties` do not list, also the names of its sibling members.
- Two members give the property types that have no common value, such as `format: date-time` in one member and a `$ref` to an object schema in another.

**Fix:**

- For a closed base, remove `additionalProperties: false` from the base, then add `unevaluatedProperties: false` to each component that extends it.
- For a closed member of the schema itself, replace its `additionalProperties: false` with `unevaluatedProperties: false` beside the `allOf`. The message names that member.
- For two types, give the property one type in every member.

### OPENAPI_COMPOSITION_UNSATISFIABLE

**allOf that no object satisfies.** A required property of an `allOf` cannot hold a value, for the reasons that [OPENAPI_COMPOSITION_PROPERTY_NEVER](#openapi-composition-property-never) gives, so the schema accepts no object. Generation stops. The message names each such property, its cause and the fix. **Fix:** Apply the fix of OPENAPI_COMPOSITION_PROPERTY_NEVER to each property that the message names.

**Required property that holds no value.** An object schema lists a property as required, and the schema of that property is an empty `enum`, an `enum` or `const` that its `type`, a limit beside it or its `not` excludes (`{ type: 'string', const: 1 }`, `{ type: 'integer', minimum: 2, const: 1 }`, `{ enum: [1], not: { enum: [1] } }`), `not: true` or `false`. The limits are `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `minProperties` and `maxProperties`, each for a value of its own kind. No value satisfies it, so the schema accepts no object. Generation stops. The message names the property. **Fix:** Remove the property from `required`, or give it a schema that accepts a value.

**allOf members with no common type.** The members of an `allOf` declare JSON types that share no value. No value satisfies the schema, so generation stops. Examples:

- `type: string` (also `format: date-time`) beside a `$ref` to an object schema.
- `type: string` beside `type: number`.

An `integer` member and a `number` member share the integers. A member that declares no `type` makes no claim. The message names each member that declares a type.

**Fix:**

- Give the members a type that they share.
- Or remove the member that does not fit.

### OPENAPI_DISCRIMINATOR_IMPLICIT_VALUE

**Implicit discriminator value.** A discriminated-union variant has no explicit `discriminator.mapping` entry, so it's selected by its raw component name — which differs from the generated model name. This is a warning: generation continues, and decoding still works using the raw component name as the implicit value.

**Fix:** Add an explicit `mapping` entry if the JSON value should differ from the raw component name.

### OPENAPI_DISCRIMINATOR_INHERITANCE_UNSUPPORTED

**Unsupported discriminator inheritance.** A schema declares a `discriminator` without `oneOf`/`anyOf` — the pattern for selecting a subtype through `allOf` inheritance. This is a warning: generation continues, but a subtype that extends the schema through `allOf` is never selected when the base type is decoded.

**Fix:** Restructure the schema as a `oneOf`/`anyOf` with `discriminator`, if a subtype needs to be selected on decode.

### OPENAPI_DISCRIMINATOR_NOT_LOWERED

**Discriminator unusable for conversion.** A schema has a `discriminator` with `oneOf`/`anyOf`, but not every variant resolves to an exact component-schema reference — for example, an inline variant. This is a warning: generation continues, but the discriminator isn't used to pick a variant when decoding. **Fix:** Make every `oneOf`/`anyOf` variant an exact `$ref` to a component schema.

### OPENAPI_DISCRIMINATOR_VARIANT_UNSELECTED

**Variant that no discriminator value selects.** A `oneOf`/`anyOf` with a `discriminator` has a variant, other than the `defaultMapping` schema, that no tag value selects. A value names its component unless a `mapping` has that value, so a `mapping` key equal to the variant's component name, such as `mapping: { Cat: Dog }`, sends that value to another schema and leaves the variant with none. Generation stops. The message names the variant, the key and the schema the key targets.

**Fix:**

- Give the variant a mapping value of its own, for example `feline: '#/components/schemas/Cat'`.
- Or remove the variant from the union.

### OPENAPI_KEYWORD_NOT_CARRIED

**App model over an SDK schema that the model cannot check in full.** An app model uses a type of a golem-mode SDK. The schema of that type has a keyword that the model descriptors do not carry. The SDK checks the full schema. The model of the app checks only through its descriptors, so a bad value can pass. Generation stops. The message names each keyword.

The descriptors do not carry these keywords:

- `pattern`, `minLength`, `maxLength`, `enum`, `const`, `not`, `if`, `allOf`, `anyOf` or `oneOf` on a string with `format: date-time`. The model holds a date value, not its text.
- `unevaluatedProperties` or `unevaluatedItems` beside `if`, `dependentSchemas`, `oneOf` or `anyOf`.
- `additionalItems`.
- A keyword of the schema beside a `$ref`.

A schema that carries these keywords does not stop an SDK. The SDK client checks a request body in its wire form. The SDK still converts the dates of the body.

**Fix:**

- Use the SDK type in the client code, and give the app model its own type.
- Or change the schema so that the descriptors carry the keyword.

### OPENAPI_MOBX_NEEDS_GOLEM_MODE

**MobX with a standalone SDK.** The `openapi-ts` block turns on the [`mobx` extension](/reference/config#mobx-extension), and the SDK job has `mode: standalone`, which is the default. A standalone SDK carries its own copy of the runtime, and that copy has no MobX support. This is an error: generation writes nothing.

**Fix:**

- Set `mode: golem` on the SDK job.
- Or remove `mobx` from `extensions` in the `openapi-ts` block.

### OPENAPI_OPERATION_RENAMED

**Operation renamed.** The generated operation name is a JavaScript reserved word or an existing client member name (such as `constructor`), so the generator appends its allocator's suffix to make it distinct. This is a warning: generation continues, but the operation's exported name no longer matches its `operationId` or inferred name.

**Fix:** Give the operation an `operationId` that isn't a JavaScript reserved word or client member name, if you need the two to match exactly.

### OPENAPI_PARAMETER_STYLE_NOT_ALLOWED

**Parameter style that its place does not have.** A parameter has a `style` that OpenAPI does not allow in its place. A path parameter has `matrix`, `label` or `simple`. A query parameter has `form`, `spaceDelimited`, `pipeDelimited` or `deepObject`. A header parameter has `simple`. A cookie parameter has `form` or `cookie`. The client cannot write such a parameter. The check covers the parameters of webhooks and callbacks too. This is an error: generation writes nothing.

**Fix:** Use a style that OpenAPI allows for the place of the parameter, or leave the style out.

### OPENAPI_RESERVED_HEADER

**Reserved header parameter ignored.** A header parameter is named `Accept`, `Content-Type` or `Authorization`, in any letter case. OpenAPI says to ignore such a parameter. The generated input has no field for it and the client does not send it. The message names the operation and the header. This is a warning: generation continues.

**Fix:**

- Remove the parameter from the document.
- To send `Authorization`, declare a security scheme.
- To set `Content-Type` or `Accept`, declare the media types of the request body or the responses.

### OPENAPI_SERVER_OVERRIDE_IGNORED

**Operation servers ignored.** The document has no root `servers`, and an operation, or its path item, lists its own `servers`. A client of a document without servers requires `baseUrl`, and `baseUrl` wins over every server list, so the client uses `baseUrl` for that operation. This is a warning: generation continues.

**Fix:**

- Pass `baseUrl` to the client.
- Or list the servers at the root of the document, so that the operation list can override them.

### OPENAPI_UNION_DISCRIMINATOR_MISSING

**Object union with no literal tag.** A `oneOf`/`anyOf` of objects needs a conversion (a variant holds a `date-time` string, or a model), and no property tells the variants apart:

- The union has no `discriminator`.
- The variants have no required `const` or single-value `enum` property that differs between variants.

Generation does not try the variants in turn, so it stops. The message names the schema, where it sits in the document, and lists the variants.

**Fix:**

- Add a required `const` or `enum` property with a different value to each variant.
- Or add a `discriminator` (`propertyName` and `mapping`) to the `oneOf`/`anyOf`, and make each variant a component schema that carries that property.
