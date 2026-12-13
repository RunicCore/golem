// nodeSpecifierEdits gives the text of each import specifier that Node loads as ESM, from the compiler's own resolution of the
// specifier. The fixture (tests/fixtures/node-specifiers) is a Bundler project: no `.js` on its relative imports, an alias with no
// `baseUrl`, and fake packages with and without an `exports` map. TypeScript 6 and 7 writing the same text is the identity test's claim.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolvePathsAliasTarget } from '#golem/node-specifiers';
import { copyFixture, fileFixtureScope, onceShared, type FixtureScope } from './fixture-project.js';
import { writeModelSources } from './model-project.js';
import { createNodeSpecifierProject, editProjectSources, type EditedSource } from './support/node-specifiers-project.js';

const scope = fileFixtureScope();

/** A project of the fixture's runnable sources (`src/`) and its compile-only edge cases (`src/edges/`), under the given extra options. */
function fixtureProject(t: FixtureScope, compilerOptions?: Readonly<Record<string, unknown>>): string {
  const root = createNodeSpecifierProject(t, { prefix: 'golem-node-specifiers-', ...(compilerOptions ? { compilerOptions } : {}) });
  copyFixture(path.join(root, 'src'), 'node-specifiers/src');
  copyFixture(path.join(root, 'src/edges'), 'node-specifiers/edges/src');
  return root;
}

const fixtureRun = onceShared(async () => editProjectSources(fixtureProject(scope)));

async function edited(file: string): Promise<EditedSource> {
  const found = (await fixtureRun()).get(file);
  assert.ok(found, `${file} is a project source`);
  return found;
}

test('relative import without an extension gets the emitted extension', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('./x'), './x.js');
});

test('a side-effect import of a script file, which has no module symbol, gets the emitted extension', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('./setup'), './setup.js');
});

test('a side-effect import through a paths alias of a script file gets the relative path of the emitted file', async () => {
  // protects: T-146 a paths alias to a script file gets a Node-loadable path
  assert.equal((await edited('src/main.ts')).specifiers.get('@lib/boot'), './lib/boot.js');
});

test('relative folder import gets /index and the emitted extension, also with a trailing slash', async () => {
  const { specifiers } = (await edited('src/main.ts'));
  assert.equal(specifiers.get('./dir'), './dir/index.js');
  assert.equal(specifiers.get('./dir/'), './dir/index.js');
});

test('a barrel import of . and .. names the index file of that folder', async () => {
  const { specifiers } = await edited('src/sub/a.ts');
  assert.equal(specifiers.get('.'), './index.js');
  assert.equal(specifiers.get('..'), '../index.js');
});

test('a relative .ts import becomes the emitted .js path', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('./ts-named.ts'), './ts-named.js');
});

test('a relative import of a .js program source gets .js when it has no extension', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('./legacy'), './legacy.js');
});

test('a relative import that already ends in .js keeps its text', async () => {
  assert.match((await edited('src/main.ts')).code, /^import \{ alreadyValue \} from '\.\/already\.js';$/m);
});

test('a specifier whose target is a .d.ts program source or a .json file keeps its text', async () => {
  const { code } = await edited('src/main.ts');
  assert.match(code, /^import type \{ DeclOnly \} from '\.\/decl-only';$/m);
  assert.match(code, /^import type \{ Shape \} from '@lib\/shapes';$/m);
  assert.match((await edited('src/edges/edges.ts')).code, /^import data from '\.\/data\.json' with \{ type: 'json' \};$/m);
});

test('export from and a dynamic import with one string literal change like an import', async () => {
  assert.equal((await edited('src/reexport.ts')).code, "export * from './x.js';\nexport { dirInner as chain } from './dir/inner.js';\n");
  const { specifiers } = await edited('src/main.ts');
  assert.equal(specifiers.get('./lazy'), './lazy.js');
  assert.equal(specifiers.get('./lazy2'), './lazy2.js');
});

test('a type-only import changes too, so an import that the rewrite adds can copy its text', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('./types'), './types.js');
});

test('a paths alias, also a key with no *, becomes the relative path to its target', async () => {
  const main = (await edited('src/main.ts')).specifiers;
  assert.equal(main.get('@lib/ids'), './lib/ids.js');
  assert.equal(main.get('@ids'), './lib/ids.js');
  assert.equal((await edited('src/sub/a.ts')).specifiers.get('@lib/ids'), '../lib/ids.js');
});

test('a deep path of a package without exports gets .js, or /index.js for a folder', async () => {
  const { specifiers } = await edited('src/main.ts');
  assert.equal(specifiers.get('plain/helpers/thing'), 'plain/helpers/thing.js');
  assert.equal(specifiers.get('plain/folder'), 'plain/folder/index.js');
});

test('a deep path of a scoped package gets .js', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('@scoped/kit/deep/util'), '@scoped/kit/deep/util.js');
});

test('a deep path of a package typed by @types gets .js when the package has the runtime file', async () => {
  assert.equal((await edited('src/main.ts')).specifiers.get('lodashy/debounce'), 'lodashy/debounce.js');
});

test('a deep path of a package with exports keeps its text, also when a nested package.json has none', async () => {
  const { code } = await edited('src/main.ts');
  assert.match(code, /^import \{ feature \} from 'guarded\/feature';$/m);
  assert.match(code, /^import \{ nestedThing \} from 'guarded\/nested\/thing';$/m);
});

test('a bare package name and a deep path that already ends in .js keep their text', async () => {
  assert.match((await edited('src/main.ts')).code, /^import plain from 'plain';$/m);
  assert.match((await edited('src/edges/edges.ts')).code, /^import \{ thing as spelled \} from 'plain\/helpers\/thing\.js';$/m);
});

test('a specifier that the checker cannot resolve keeps its text, also a # import and a URL', async () => {
  const { code } = await edited('src/edges/edges.ts');
  assert.match(code, /^import '\.\/missing';$/m);
  assert.match(code, /^import '#internal';$/m);
  assert.match(code, /^import 'https:\/\/example\.com\/lib\.js';$/m);
});

test('a specifier with a # in its path keeps its text', async () => {
  assert.match((await edited('src/edges/edges.ts')).code, /^import '\.\/frag#ment';$/m);
});

test('.mts and .cts targets get .mjs and .cjs, and a .mjs import keeps its text', async () => {
  const { specifiers } = await edited('src/edges/edges.ts');
  assert.equal(specifiers.get('./esm.mts'), './esm.mjs');
  assert.equal(specifiers.get('./cjs.cts'), './cjs.cjs');
  assert.equal(specifiers.has('./esm.mjs'), false);
});

test('a .tsx target gets .jsx when jsx is preserve, else .js', async t => {
  const preserved = editProjectSources(fixtureProject(t, { jsx: 'preserve' })).get('src/edges/edges.ts');
  const compiled = editProjectSources(fixtureProject(t, { jsx: 'react-jsx' })).get('src/edges/edges.ts');
  assert.equal(preserved?.specifiers.get('./view'), './view.jsx');
  assert.equal(compiled?.specifiers.get('./view'), './view.js');
});

test('an escaped specifier literal is replaced by its source position and keeps its quotes', t => {
  const root = createNodeSpecifierProject(t, { prefix: 'golem-node-specifiers-escaped-' });
  writeModelSources(path.join(root, 'src'), {
    'x.ts': 'export const x = 1;\n',
    'escaped.ts': 'import "./\\u0078";\nexport * from \'./\\x78\';\n',
  });
  assert.equal(editProjectSources(root).get('src/escaped.ts')?.code, 'import "./x.js";\nexport * from \'./x.js\';\n');
});

test('a specifier whose new text holds the quote of its literal keeps its text', t => {
  const root = createNodeSpecifierProject(t, { prefix: 'golem-node-specifiers-quote-' });
  writeModelSources(path.join(root, 'src'), {
    "it's.ts": 'export const quoted = 1;\n',
    'single.ts': "import './it\\'s';\n",
    'double.ts': 'import "./it\'s";\n',
  });
  const results = editProjectSources(root);
  assert.equal(results.get('src/single.ts')?.code, "import './it\\'s';\n");
  assert.equal(results.get('src/double.ts')?.code, 'import "./it\'s.js";\n');
});

test('a source phase import and import attributes keep their form while a relative specifier next to them changes', t => {
  // protects: T-350 TypeScript 7.1 import forms (source phase, with attributes) survive the specifier edits
  const root = createNodeSpecifierProject(t, { prefix: 'golem-node-specifiers-forms-', compilerOptions: { lib: ['es2026', 'esnext.modulesource'] } });
  writeModelSources(path.join(root, 'src'), {
    'x.ts': 'export const x = 1;\nexport const y = 2;\n',
    'config.json': '{"mode":"strict"}\n',
    'wasm.d.ts': "declare module '*.wasm' {}\n",
    'forms.ts': `import source wasmSource from './mod.wasm';
import config from './config.json' with { type: 'json' };
import { x } from './x' with { 'resolution-mode': 'import' };
export const lazy = () => import('./x', { with: { 'resolution-mode': 'import' } });
export { y } from './x' with { 'resolution-mode': 'import' };
export { default as data } from './config.json' with { type: 'json' };
export { config, wasmSource, x };
`,
  });
  const forms = editProjectSources(root).get('src/forms.ts');
  assert.equal(forms?.code, `import source wasmSource from './mod.wasm';
import config from './config.json' with { type: 'json' };
import { x } from './x.js' with { 'resolution-mode': 'import' };
export const lazy = () => import('./x.js', { with: { 'resolution-mode': 'import' } });
export { y } from './x.js' with { 'resolution-mode': 'import' };
export { default as data } from './config.json' with { type: 'json' };
export { config, wasmSource, x };
`);
});

test('a paths pattern whose prefix and suffix overlap in the specifier does not match it', t => {
  // protects: bug matchStarPattern('ab*ba', 'aba') matched with an empty star because the prefix and suffix overlap
  const root = createNodeSpecifierProject(t, {
    prefix: 'golem-node-specifiers-overlap-',
    compilerOptions: { paths: { 'ab*ba': ['./src/lib/pre*post'] } },
  });
  writeModelSources(path.join(root, 'src'), {
    'lib/preXpost.ts': 'var matched = 1;\n',
    'lib/prepost.ts': 'var overlapped = 1;\n',
    'main.ts': "import 'abXba';\nimport 'aba';\n",
  });
  assert.equal(editProjectSources(root).get('src/main.ts')?.code, "import './lib/preXpost.js';\nimport 'aba';\n");
});

test('resolvePathsAliasTarget resolves .mts, .cts, spelled .js suffixes, excludes declarations, and prefers lexical symlink paths', t => {
  // protects: T-1128 shared paths alias resolution for emitted and remapped model files
  const root = createNodeSpecifierProject(t, { prefix: 'golem-resolve-paths-alias-' });
  const realDir = path.join(root, 'external-lib');
  const linkedDir = path.join(root, 'src/linked');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'guard.ts'), 'export const ok = true;\n');
  fs.symlinkSync(realDir, linkedDir, 'dir');

  const posixRoot = root.split(path.sep).join('/');
  const compilerOptions = {
    pathsBasePath: posixRoot,
    paths: { '@app/*': ['./src/*'] },
  };
  const projectSources = new Set([
    `${posixRoot}/src/guard.ts`,
    `${posixRoot}/src/dual.ts`,
    `${posixRoot}/src/dual.mts`,
    `${posixRoot}/src/esm.mts`,
    `${posixRoot}/src/cjs.cts`,
    `${posixRoot}/src/types.d.ts`,
    `${posixRoot}/src/types-m.d.mts`,
    `${posixRoot}/src/types-c.d.cts`,
    `${posixRoot}/src/styles.d.css.ts`,
    `${posixRoot}/src/linked/guard.ts`,
  ]);

  assert.equal(resolvePathsAliasTarget('@app/guard.js', compilerOptions, projectSources), `${posixRoot}/src/guard.ts`);
  assert.equal(resolvePathsAliasTarget('@app/guard.mjs', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/guard.cjs', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/dual.mjs', compilerOptions, projectSources), `${posixRoot}/src/dual.mts`);
  assert.equal(resolvePathsAliasTarget('@app/esm', compilerOptions, projectSources), `${posixRoot}/src/esm.mts`);
  assert.equal(resolvePathsAliasTarget('@app/esm.mjs', compilerOptions, projectSources), `${posixRoot}/src/esm.mts`);
  assert.equal(resolvePathsAliasTarget('@app/cjs', compilerOptions, projectSources), `${posixRoot}/src/cjs.cts`);
  assert.equal(resolvePathsAliasTarget('@app/cjs.cjs', compilerOptions, projectSources), `${posixRoot}/src/cjs.cts`);
  assert.equal(resolvePathsAliasTarget('@app/types', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/types-m', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/types-c', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/styles.d.css', compilerOptions, projectSources), undefined);
  assert.equal(resolvePathsAliasTarget('@app/linked/guard.js', compilerOptions, projectSources), `${posixRoot}/src/linked/guard.ts`);
});
