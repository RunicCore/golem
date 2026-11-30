/**
 * The runtime names that a standalone generated SDK imports. golem's build bundles this entry into the one minified file that
 * the OpenAPI-to-TypeScript package ships (`scripts/build-sdk-runtime.mjs`), so an SDK runs with no `@exprtlabs/golem` installed.
 * The entry holds no codec registry, because a standalone SDK registers no codec (no `createObjectCodec`). The bundle takes from
 * `model-registry.ts` only the lookups that `conversion.ts` calls (`findGeneratedModelDefinition`, `isGeneratedModel`), which find no
 * model in a standalone SDK; `registerGeneratedModel` stays out.
 * The path is internal: the names may change in any release.
 */
export * from './runtime-client.js';
export * from './runtime-client-validation.js';
export * from './runtime-temporal.js';
export * from './runtime-validation.js';
export * from './runtime-sdk-serde.js';
