// Bundles the SDK runtime entry of @exprtlabs/golem into the files that @exprtlabs/golem-openapi-ts ships in `sdk-runtime/`.
// A standalone SDK copies them, so its runtime needs no installed golem. The files are:
//   <domain>.impl.ts  minified domain bundles behind `// @ts-nocheck` (validation.impl.ts, serde.impl.ts, client.impl.ts, client-validation.impl.ts, temporal.impl.ts) plus shared `chunk-*.ts` files; tsc copies a .ts value file to the SDK's outDir, but not a .js and .d.ts pair
//   <domain>.ts       typed per-domain facades casting each export to its declared type so consumers pull only their domain chunk
//   runtime.ts        backwards-compatible barrel re-exporting all domain facades
//   runtime.types.ts  the types barrel over the copied declaration files in types/
// The output depends on the compiled entry only, so two builds of one source give the same bytes.
// `--check` builds the files in memory and fails when the files on disk differ, which a `tsc` run on the entry alone leaves stale.
import { build } from 'esbuild';
import * as ast from 'typescript/ast';
import { API } from 'typescript/sync';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'packages/golem/dist');
const output = path.join(root, 'packages/golem-openapi-ts/sdk-runtime');
const entry = 'runtime-sdk';
// The types that generated SDK code names besides the values of the entry.
const barrelTypes = [
  ['client', [
    'ApiOperation', 'AuthContext', 'BasicAuthValue', 'BasicCredentials', 'BodyEncoder', 'BodyEncoderContext', 'ClientOptions', 'EncodedBody',
    'EncodingMetadata', 'MutualTlsTransport', 'OperationCodecs', 'ParameterSerializer',
    'ParameterSerializerContext', 'RequestOptions', 'ResponseHeaderDecoder', 'ResponseHeaderDecoderContext', 'RuntimeResponseContract',
    'RuntimeSecuritySchemes', 'StreamDecoder', 'StreamDecoderContext', 'TokenAuthValue', 'UndeclaredResponseError', 'WireBinaryCodec',
  ]],
  ['conversion', ['StripPlan']],
  ['object-codec', ['DecodeOptions', 'EncodeOptions', 'SerdeOptions', 'ValidateOptions']],
  ['schema-registry-validation', ['OperationRuntimeValidators']],
  ['issue-messages', ['SchemaIssue']],
  ['validation-runtime', ['Evaluation']],
  ['errors', ['JsonValue']],
];

const compiler = new API({ cwd: root });
const declarationSources = new Map();
/** The syntax tree of a declaration file below `dist`, read once. */
function declarationTree(relative) {
  if (!declarationSources.has(relative)) {
    const file = path.join(dist, relative);
    declarationSources.set(relative, compiler.createSourceFile(file, fs.readFileSync(file, 'utf8')).sourceFile);
  }
  return declarationSources.get(relative);
}

/** The module specifiers that a declaration file imports, re-exports or names in an `import()` type. */
function moduleSpecifiers(tree) {
  const found = [];
  const visit = (node) => {
    if ((ast.isImportDeclaration(node) || ast.isExportDeclaration(node)) && node.moduleSpecifier && ast.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    else if (ast.isImportTypeNode(node) && ast.isLiteralTypeNode(node.argument) && ast.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text);
    node.forEachChild(visit);
  };
  visit(tree);
  return found;
}

/** The declaration files that `entry.d.ts` reaches through relative imports, as paths below `dist`. */
function declarationClosure() {
  const seen = new Set();
  const visit = (relative) => {
    if (seen.has(relative)) return;
    seen.add(relative);
    for (const specifier of moduleSpecifiers(declarationTree(relative))) {
      if (specifier.startsWith('.') && specifier.endsWith('.js')) visit(path.posix.normalize(path.posix.join(path.posix.dirname(relative), `${specifier.slice(0, -'.js'.length)}.d.ts`)));
    }
  };
  visit(`${entry}.d.ts`);
  return [...seen].sort();
}

/** The names that a declaration file exports as a class or an enum. A `const enum` is no value, so it stays out. */
function classAndEnumNames(tree) {
  const hasModifier = (node, kind) => node.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
  return tree.statements
    .filter((node) => (ast.isClassDeclaration(node) || ast.isEnumDeclaration(node)) && node.name && hasModifier(node, ast.SyntaxKind.ExportKeyword) && !hasModifier(node, ast.SyntaxKind.ConstKeyword))
    .map((node) => node.name.text);
}

const domains = [
  { facade: 'client', entry: 'runtime-client' },
  { facade: 'client-validation', entry: 'runtime-client-validation' },
  { facade: 'temporal', entry: 'runtime-temporal' },
  { facade: 'validation', entry: 'runtime-validation' },
  { facade: 'serde', entry: 'runtime-sdk-serde' },
];

const bundle = await build({
  absWorkingDir: root,
  entryPoints: Object.fromEntries(domains.map(({ facade, entry: domainEntry }) => [`${facade}.impl`, path.join(dist, `${domainEntry}.js`)])),
  bundle: true,
  splitting: true,
  minify: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  legalComments: 'none',
  write: false,
  metafile: true,
  outdir: '.',
  chunkNames: 'chunk-[hash]',
  logLevel: 'warning',
});

const closure = declarationClosure();
const files = new Map(closure.map((relative) => [path.join('types', relative), fs.readFileSync(path.join(dist, relative))]));
for (const outputFile of bundle.outputFiles) {
  const base = path.basename(outputFile.path);
  const tsName = base.endsWith('.js') ? `${base.slice(0, -'.js'.length)}.ts` : base;
  files.set(tsName, `// @ts-nocheck\n${outputFile.text}`);
}
// A class or an enum is a value and a type at once, so the facade also exports its type: generated code names `ClientRuntime` as both.
const declared = new Set(closure.flatMap((relative) => classAndEnumNames(declarationTree(relative))));
compiler.close();
// Emit one typed facade per domain so consumers (e.g. standalone validators) pull only their domain chunk.
for (const { facade, entry: domainEntry } of domains) {
  const meta = Object.entries(bundle.metafile.outputs).find(([outPath]) => path.basename(outPath) === `${facade}.impl.js`);
  if (!meta) throw new Error(`Missing esbuild output for ${facade}.impl.js`);
  const domainExports = meta[1].exports.slice().sort();
  files.set(`${facade}.ts`, [
    `import * as impl from './${facade}.impl.js';`,
    `import type * as Types from './types/${domainEntry}.js';`,
    ...domainExports.flatMap((name) => [
      `export const ${name} = impl.${name} as unknown as typeof Types.${name};`,
      ...(declared.has(name) ? [`export type ${name} = Types.${name};`] : []),
    ]),
    '',
  ].join('\n'));
}
// Backwards-compatible barrel re-exporting all domain facades.
files.set('runtime.ts', [
  ...domains.map(({ facade }) => `export * from './${facade}.js';`),
  '',
].join('\n'));
files.set('runtime.types.ts', [
  `export type * from './types/${entry}.js';`,
  ...barrelTypes.map(([module, names]) => `export type { ${names.join(', ')} } from './types/${module}.js';`),
  '',
].join('\n'));

if (process.argv.includes('--check')) {
  const onDisk = fs.existsSync(output) ? fs.readdirSync(output, { recursive: true, encoding: 'utf8' }).filter((name) => fs.statSync(path.join(output, name)).isFile()) : [];
  const stale = [...files].filter(([name, content]) => !onDisk.includes(name) || !fs.readFileSync(path.join(output, name)).equals(Buffer.from(content)));
  const extra = onDisk.filter((name) => !files.has(name));
  if (stale.length > 0 || extra.length > 0) {
    console.error(`The SDK runtime in ${path.relative(root, output)} is stale against packages/golem/dist. Run: npm run build -w @exprtlabs/golem\n${[...stale.map(([name]) => `  differs: ${name}`), ...extra.map((name) => `  extra: ${name}`)].join('\n')}`);
    process.exit(1);
  }
} else {
  fs.rmSync(output, { recursive: true, force: true });
  for (const [name, content] of files) {
    fs.mkdirSync(path.dirname(path.join(output, name)), { recursive: true });
    fs.writeFileSync(path.join(output, name), content);
  }
}
