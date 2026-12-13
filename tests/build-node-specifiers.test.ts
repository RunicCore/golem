// golem build writes the import paths Node loads: a Bundler project (no `.js` on its relative imports, an alias with no `baseUrl`,
// deep paths into packages with no `exports` map) builds to JavaScript that Node runs as ESM and to declarations that a NodeNext consumer resolves. The unit text of each specifier is
// tests/node-specifiers.test.ts; this file proves the build applies it, in the emitted code and in its source maps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runBuild } from '#golem/build';
import { decodeMappings } from '#golem/source-map';
import { copyFixture, fileFixtureScope, linkProjectPackages, onceShared } from './fixture-project.js';
import { createModelProject, MINIMAL_GOLEM_YAML, writeModelSources } from './model-project.js';
import { build, editTsconfig, TSC } from './support/build-project.js';
import { createNodeSpecifierProject } from './support/node-specifiers-project.js';
import { command, workspace } from './support/process.js';

const scope = fileFixtureScope();

// A class model that a call site imports with `import type`: the build adds the value import of the class for `construct`, and it copies the specifier of the type-only import.
const ITEM_MODEL = `import { model, type IModel } from '@exprtlabs/golem/model';

export type TItem = IModel<{ title: string }>;
export class Item extends model<TItem>() {}
`;
const CONSTRUCT_SITE = `import { parse } from '@exprtlabs/golem/serde';
import type { Item } from './item.model';

const item = parse<Item>('{"title":"built"}');
console.log(\`\${item.constructor.name}:\${item.title}\`);
`;

// The declarations of a Bundler project. `thing` is inferred from `make`, so declaration emit writes the specifier of `./widget` itself.
const DECLARED_SOURCES = {
  'widget.ts': 'export interface Widget { readonly size: number }\n',
  'factory.ts': "import type { Widget } from './widget';\nexport function make(): Widget { return { size: 3 }; }\n",
  'api.ts': `import { id } from '@lib/ids';
import { debounce } from 'lodashy/debounce';
import { make } from './factory';
export { chain } from './reexport';
export * from './dir';
export const identifier: typeof id = id;
export const debounced: typeof debounce = debounce;
export const thing = make();
export const loadLazy = () => import('./lazy');
`,
};
// A NodeNext consumer of the built package: every import of its declarations needs the extension Node loads, and a package deep path needs its file.
const consumerSource = (declarations: string): string => `import { chain, debounced, dirValue, identifier, loadLazy, thing } from '../${declarations}/api.js';

export const size: number = thing.size;
// @ts-expect-error The size of a widget is a number.
export const wrongSize: string = thing.size;
export const values: [string, string, string, string] = [chain, debounced, dirValue, identifier];
export const lazy: Promise<{ readonly lazyValue: string }> = loadLazy();
`;

/** The fixture project with a golem build over it. The fixture holds the user sources; the tests read what the build wrote. */
function fixtureProject(compilerOptions: Readonly<Record<string, unknown>>): string {
  const root = createNodeSpecifierProject(scope, { prefix: 'golem-build-node-specifiers-', compilerOptions });
  copyFixture(path.join(root, 'src'), 'node-specifiers/src');
  writeModelSources(path.join(root, 'src'), { 'item.model.ts': ITEM_MODEL, 'construct.ts': CONSTRUCT_SITE, ...DECLARED_SOURCES });
  fs.writeFileSync(path.join(root, 'golem.yaml'), MINIMAL_GOLEM_YAML);
  linkProjectPackages(root, { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') });
  return root;
}

async function buildFixture(compilerOptions: Readonly<Record<string, unknown>>) {
  const root = fixtureProject(compilerOptions);
  const main = fs.readFileSync(path.join(root, 'src/main.ts'), 'utf8');
  const result = await build(root);
  return { root, result, main };
}

const built = onceShared(() => buildFixture({ sourceMap: true, declaration: true }));
const declarationsOnly = onceShared(() => buildFixture({ emitDeclarationOnly: true, declaration: true, declarationDir: 'types' }));

// A build with no rootDir and sources in two folders: the compiler's output root is the tsconfig directory, so the declarations land in build/src/ and build/tools/.
const noRootDir = onceShared(async () => {
  const root = fixtureProject({ declaration: true, rootDir: undefined });
  writeModelSources(root, { 'tools/probe.ts': "export { thing } from '../src/api';\n" });
  editTsconfig(root, tsconfig => { tsconfig.include = ['src/**/*.ts', 'src/**/*.js', 'tools/**/*.ts']; });
  return { root, result: await build(root) };
});

/**
 * Type-checks the NodeNext consumer of each build's declarations in one compiler run, with `skipLibCheck` off so the declarations themselves
 * are checked. The compiler's diagnostics are split by the project they name: a failing consumer shows its own lines, and no other.
 */
const consumerOutputs = onceShared(async (): Promise<ReadonlyMap<string, string>> => {
  const sites = [
    { root: (await built()).root, declarations: 'build' },
    { root: (await declarationsOnly()).root, declarations: 'types' },
    { root: (await noRootDir()).root, declarations: 'build/src' },
  ];
  const files = sites.map(({ root, declarations }) => {
    const file = path.join(root, 'consumer/index.mts');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, consumerSource(declarations));
    return file;
  });
  const tsconfig = path.join(sites[0]!.root, 'consumer/tsconfig.json');
  fs.writeFileSync(tsconfig, JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true, skipLibCheck: false, types: [] },
    files,
  }));
  const checked = await command(path.dirname(tsconfig), process.execPath, [TSC, '-p', 'tsconfig.json', '--pretty', 'false'], { allowFailure: true });
  const lines = new Map(sites.map(({ root }) => [root, [] as string[]]));
  let owner: string | undefined;
  for (const line of `${checked.stdout}${checked.stderr}`.split('\n').filter(text => text !== '')) {
    // A diagnostic starts at the margin and names its file; the lines under it are indented and belong to it.
    if (/^\S/.test(line)) owner = sites.find(({ root }) => line.includes(path.basename(root)))?.root;
    for (const [root, own] of lines) if (owner === undefined || owner === root) own.push(line);
  }
  return new Map([...lines].map(([root, own]) => [root, own.join('\n')]));
});

async function consumerOutput(root: string): Promise<string> {
  return (await consumerOutputs()).get(root)!;
}

async function runBuilt(file: string): Promise<string> {
  const { root } = await built();
  return (await command(root, process.execPath, [path.join('build', file)])).stdout.trim();
}

test('golem build emits JavaScript that Node runs as ESM from extensionless, folder, alias and package deep-path imports', async () => {
  assert.equal((await built()).result.exitCode, 0);
  assert.equal(
    await runBuilt('main.js'),
    'x,dir,sibling+root+id,ts-named,id,already,legacy,inner,plain,thing,folder,kit,feature,nested,lazy,1,declared,3,dir,id,debounce,true,lazy2,true',
  );
});

test('the import that the build adds for a type-only class import loads in Node', async () => {
  assert.equal(await runBuilt('construct.js'), 'Item:built');
});

test('the source map of a line with an edited specifier points at the original line', async () => {
  const { root, main } = await built();
  const mapFile = path.join(root, 'build/main.js.map');
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8')) as { sources: string[]; mappings: string };
  assert.deepEqual(map.sources.map(entry => path.resolve(path.dirname(mapFile), entry)), [path.join(root, 'src/main.ts')]);
  const generated = fs.readFileSync(path.join(root, 'build/main.js'), 'utf8').split('\n');
  const line = generated.findIndex(text => text.includes("import('./lazy.js')"));
  assert.notEqual(line, -1);
  const column = generated[line]!.indexOf('./lazy.js');
  const segment = [...decodeMappings(map.mappings)[line]!].reverse().find(candidate => candidate[0]! <= column);
  assert.ok(segment, 'a segment covers the edited specifier');
  assert.equal(segment[2], main.split('\n').findIndex(text => text.includes("import('./lazy')")));
});

test('a second golem build keeps the codec key of the class model that imports its generated base without .js', async () => {
  const { root } = await built();
  assert.equal((await build(root)).exitCode, 0);
  assert.equal(await runBuilt('construct.js'), 'Item:built');
});

test('a NodeNext consumer type-checks against the declarations that golem build writes for a Bundler project', async () => {
  // protects: T-144 the declarations carry the specifiers Node resolves, as the JavaScript does
  const { root } = await built();
  assert.equal(await consumerOutput(root), '', 'the consumer of the declarations in build/ type-checks');
});

test('a declarations-only build writes the same Node-resolvable declarations into its declarationDir', async () => {
  // protects: T-144 the emitDeclarationOnly branch changes the import paths too
  const { root, result } = await declarationsOnly();
  assert.equal(result.exitCode, 0);
  assert.equal(fs.existsSync(path.join(root, 'build')), false, 'no JavaScript and no declaration lands in the outDir');
  assert.equal(await consumerOutput(root), '', 'the consumer of the declarations in types/ type-checks');
});

test('a build with no rootDir rewrites the declarations where the compiler wrote them, below the tsconfig directory', async () => {
  // protects: T-144 the declaration path follows tsc's rule: below the tsconfig directory when the sources share no deeper folder
  const { root, result } = await noRootDir();
  assert.equal(result.exitCode, 0);
  assert.ok(fs.existsSync(path.join(root, 'build/tools/probe.d.ts')));
  assert.equal(await consumerOutput(root), '', 'the consumer of the declarations in build/src/ type-checks');
});

const DATA_SITE = `import { parse } from '@exprtlabs/golem/serde';
import config from './config.json' with { type: 'json' };
import { label } from './label';
import type { Item } from './item.model';

const item = parse<Item>('{"title":"built"}');
console.log(\`\${item.constructor.name}:\${item.title}:\${config.mode}:\${label}\`);
`;

function formsProject(compilerOptions: Readonly<Record<string, unknown>>, extra: Readonly<Record<string, string>> = {}): string {
  const root = createNodeSpecifierProject(scope, { prefix: 'golem-build-forms-', compilerOptions });
  writeModelSources(path.join(root, 'src'), {
    'item.model.ts': ITEM_MODEL,
    'label.ts': "export const label = 'label';\n",
    'config.json': '{"mode":"strict"}\n',
    'data.ts': DATA_SITE,
    ...extra,
  });
  fs.writeFileSync(path.join(root, 'golem.yaml'), MINIMAL_GOLEM_YAML);
  linkProjectPackages(root, { '@exprtlabs/golem-model': path.join(workspace, 'packages/golem-model') });
  return root;
}

const runData = async (root: string): Promise<string> => (await command(root, process.execPath, [path.join('build', 'data.js')])).stdout.trim();

test('a build keeps a json import with attributes, rewrites the parse site and the relative specifier beside it, and Node runs the result', async () => {
  // protects: T-350 import attributes survive golem build next to a rewrite site and a specifier edit
  const root = formsProject({});
  assert.equal((await build(root)).exitCode, 0);
  const emitted = fs.readFileSync(path.join(root, 'build/data.js'), 'utf8');
  assert.match(emitted, /^import config from '\.\/config\.json' with \{ type: 'json' \};$/m);
  assert.match(emitted, /^import \{ label \} from '\.\/label\.js';$/m);
  assert.match(emitted, /requireObjectCodec\("[^"]+"\)\.parse\('\{"title":"built"\}', \{ construct: __golem_Item \}\)/);
  assert.equal(await runData(root), 'Item:built:strict:label');
});

test('a build keeps a source phase import', async () => {
  // protects: T-350 TypeScript 7.1 source phase import survives golem build
  const root = formsProject({ lib: ['es2026', 'dom', 'esnext.modulesource'] }, {
    'forms.ts': "import source wasmSource from './mod.wasm';\nexport { wasmSource };\n",
    'wasm.d.ts': "declare module '*.wasm' {}\n",
  });
  assert.equal((await build(root)).exitCode, 0);
  assert.match(fs.readFileSync(path.join(root, 'build/forms.js'), 'utf8'), /^import source wasmSource from '\.\/mod\.wasm';$/m);
  assert.equal(await runData(root), 'Item:built:strict:label');
});

test('a build accepts "target": "es2026"', async () => {
  // protects: T-350 TypeScript 7.1 adds es2026 as a stable target
  const root = formsProject({ target: 'es2026' });
  assert.equal((await build(root)).exitCode, 0);
  assert.equal(await runData(root), 'Item:built:strict:label');
});

test('remapped model build rewrites paths-aliased stringGuard (.js and .mts), composes external and inline source maps, and runs in Node ESM', async t => {
  // protects: T-1128 remapped .golem/models rewrites paths aliases and preserves composed source maps
  for (const scenario of [
    { name: 'external-map', guardFile: 'guard.ts', guardSpec: '@app/guard.js#assertPlainText', expectedImport: '../../guard.js', inline: false },
    { name: 'inline-map-mts', guardFile: 'esm-guard.mts', guardSpec: '@app/esm-guard.mjs#assertPlainText', expectedImport: '../../esm-guard.mjs', inline: true },
  ] as const) {
    const { root, sourceRoot } = createModelProject(t, {
      prefix: `golem-remapped-paths-${scenario.name}-`,
      rootDir: 'src',
      outDir: 'build',
      linkTypescript: true,
      include: ['src/**/*.ts', 'src/**/*.mts', 'src/**/*.cts'],
      compilerOptions: {
        paths: { '@app/*': ['./src/*'] },
        ...(scenario.inline ? { sourceMap: false, inlineSourceMap: true } : { sourceMap: true }),
      },
    });
    writeModelSources(sourceRoot, {
      [scenario.guardFile]: 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
      'note.model.ts': "import { model, type IModel } from '@exprtlabs/golem/model';\nexport type TNote = IModel<{ title: string }>;\nexport class Note extends model<TNote>() {}\n",
    });
    fs.writeFileSync(path.join(root, 'golem.yaml'), `version: 1\nmodel:\n  stringGuard: ${JSON.stringify(scenario.guardSpec)}\n`);
    assert.equal((await build(root)).exitCode, 0);

    const validatorsJs = path.join(root, 'build/__golem__/models/models.validators.generated.js');
    const emitted = fs.readFileSync(validatorsJs, 'utf8');
    assert.ok(emitted.includes(scenario.expectedImport), `${scenario.name}: expected ${scenario.expectedImport}`);
    assert.equal(emitted.includes('@app/'), false, `${scenario.name}: paths alias must be rewritten`);

    const mapPath = `${validatorsJs}.map`;
    if (scenario.inline) {
      assert.equal(fs.existsSync(mapPath), false, 'inlineSourceMap must not emit external .map');
      const match = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/.exec(emitted);
      assert.ok(match, 'inline source map comment present');
      const map = JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf8')) as { mappings: string };
      assert.ok(decodeMappings(map.mappings).length > 0);
    } else {
      assert.ok(fs.existsSync(mapPath), 'external source map emitted');
      const map = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as { mappings: string };
      const original = fs.readFileSync(path.join(root, '.golem/models/models.validators.generated.ts'), 'utf8').split('\n');
      const genLines = emitted.split('\n');
      const genLine = genLines.findIndex(line => line.includes(scenario.expectedImport));
      assert.notEqual(genLine, -1);
      const segment = decodeMappings(map.mappings)[genLine]?.find(candidate => candidate.length >= 4);
      assert.ok(segment, 'composed source map covers rewritten import line');
      assert.equal(segment[2], original.findIndex(line => line.includes('@app/')));
    }

    const { Note } = await import(pathToFileURL(path.join(root, 'build/note.model.js')).href) as {
      readonly Note: { parse(text: string): { readonly title: string } };
    };
    assert.equal(Note.parse('{"title":"safe"}').title, 'safe');
    assert.throws(() => Note.parse('{"title":"<bad>"}'));
  }
});

test('rootDir-less project including both src and .golem/models stays in-root without remapModels divergence and runs in Node ESM', async t => {
  // protects: T-1128 C-1 effectiveRootDir keeps parsed .golem/models roots aligned with emitProgram commonSourceDirectory
  const { root, sourceRoot } = createModelProject(t, {
    prefix: 'golem-no-rootdir-inroot-models-',
    outDir: 'build',
    linkTypescript: true,
    include: ['src/**/*.ts', '.golem/models/**/*.ts'],
    compilerOptions: {
      rootDir: undefined,
      paths: { '@app/*': ['./src/*'] },
    },
  });
  writeModelSources(sourceRoot, {
    'guard.ts': 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
    'note.model.ts': "import { model, type IModel } from '@exprtlabs/golem/model';\nexport type TNote = IModel<{ title: string }>;\nexport class Note extends model<TNote>() {}\n",
  });
  fs.writeFileSync(path.join(root, 'golem.yaml'), 'version: 1\nmodel:\n  stringGuard: "@app/guard.js#assertPlainText"\n');
  assert.equal((await build(root)).exitCode, 0);

  const validatorsJs = path.join(root, 'build/.golem/models/models.validators.generated.js');
  assert.ok(fs.existsSync(validatorsJs), 'emitted in-root under build/.golem/models');
  assert.equal(fs.existsSync(path.join(root, 'build/__golem__')), false, 'must not remap to build/__golem__');
  const emitted = fs.readFileSync(validatorsJs, 'utf8');
  assert.match(emitted, /from ['"]\.\.\/\.\.\/src\/guard\.js['"]/);
  assert.equal(emitted.includes('@app/'), false);

  const { Note } = await import(pathToFileURL(path.join(root, 'build/src/note.model.js')).href) as {
    readonly Note: { parse(text: string): { readonly title: string } };
  };
  assert.equal(Note.parse('{"title":"safe"}').title, 'safe');
  assert.throws(() => Note.parse('{"title":"<bad>"}'));
});

test('preserveSymlinks with external symlinked folder keeps effectiveRoot containment across remapped and rootDir-less builds', async t => {
  // protects: T-1129 preserveSymlinks effectiveRoot keeps symlinked sources contained for RUNM1094, remapModels, and codecImportSpecifier
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'golem-preserve-symlinks-ext-'));
  t.after(() => fs.rmSync(externalDir, { recursive: true, force: true }));
  writeModelSources(externalDir, {
    'guard.ts': 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
    'consumer.ts': "import { parse } from '@exprtlabs/golem/serde';\nimport type { Note } from '../note.model.js';\nexport const parseNote = (text: string): Note => parse<Note>(text);\n",
  });
  const noteModel = "import { model, type IModel } from '@exprtlabs/golem/model';\nexport type TNote = IModel<{ title: string }>;\nexport class Note extends model<TNote>() {}\n";

  // Case 1: explicit rootDir: 'src' (remapped models -> tests RUNM1094 + codecImportSpecifier on symlinked consumer).
  const remapped = createModelProject(t, {
    prefix: 'golem-preserve-symlinks-remapped-',
    rootDir: 'src',
    outDir: 'build',
    linkTypescript: true,
    include: ['src/**/*.ts'],
    compilerOptions: { preserveSymlinks: true },
  });
  writeModelSources(remapped.sourceRoot, { 'note.model.ts': noteModel });
  fs.symlinkSync(externalDir, path.join(remapped.sourceRoot, 'shared'), 'dir');
  fs.writeFileSync(path.join(remapped.root, 'golem.yaml'), 'version: 1\nmodel:\n  stringGuard: "./src/shared/guard.ts#assertPlainText"\n');

  assert.equal((await runBuild({ watch: false, config: path.join(remapped.root, 'golem.yaml') })).exitCode, 0);
  assert.ok(fs.existsSync(path.join(remapped.root, 'build/__golem__/models/models.validators.generated.js')), 'models remapped to build/__golem__/models');
  const remappedConsumer = path.join(remapped.root, 'build/shared/consumer.js');
  assert.match(fs.readFileSync(remappedConsumer, 'utf8'), /import ['"]\.\.\/__golem__\/models\//);
  const { parseNote: parseRemapped } = await import(pathToFileURL(remappedConsumer).href) as {
    readonly parseNote: (text: string) => { readonly title: string };
  };
  assert.equal(parseRemapped('{"title":"safe"}').title, 'safe');
  assert.throws(() => parseRemapped('{"title":"<bad>"}'));

  // Case 2: rootDir-less project with external symlinked dir (tests lexical resolveEffectiveRoots + RUNM1094 without root collapse).
  const noRoot = createModelProject(t, {
    prefix: 'golem-preserve-symlinks-no-rootdir-',
    outDir: 'build',
    linkTypescript: true,
    include: ['note.model.ts', 'shared/**/*.ts'],
    compilerOptions: { rootDir: undefined, preserveSymlinks: true },
  });
  writeModelSources(noRoot.root, { 'note.model.ts': noteModel });
  fs.symlinkSync(externalDir, path.join(noRoot.root, 'shared'), 'dir');
  fs.writeFileSync(path.join(noRoot.root, 'golem.yaml'), 'version: 1\nmodel:\n  stringGuard: "./shared/guard.ts#assertPlainText"\n');

  assert.equal((await runBuild({ watch: false, config: path.join(noRoot.root, 'golem.yaml') })).exitCode, 0);
  const inRootValidators = path.join(noRoot.root, 'build/.golem/models/models.validators.generated.js');
  assert.ok(fs.existsSync(inRootValidators), 'in-root models emitted under build/.golem/models');
  const noRootConsumer = path.join(noRoot.root, 'build/shared/consumer.js');
  const { parseNote: parseNoRoot } = await import(pathToFileURL(noRootConsumer).href) as {
    readonly parseNote: (text: string) => { readonly title: string };
  };
  assert.equal(parseNoRoot('{"title":"safe"}').title, 'safe');
  assert.throws(() => parseNoRoot('{"title":"<bad>"}'));
});
