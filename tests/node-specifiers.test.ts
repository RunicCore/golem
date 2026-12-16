// nodeSpecifierEdits gives the text of each import specifier that Node loads as ESM, from the compiler's own resolution of the
// specifier. The fixture (tests/fixtures/node-specifiers) is a Bundler project: no `.js` on its relative imports, an alias with no
// `baseUrl`, and fake packages with and without an `exports` map. TypeScript 6 and 7 writing the same text is the identity test's claim.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emittedPathOf, resolvePathsAliasTarget } from '#golem/node-specifiers';
import { packageSpecifier, readManifest } from '#golem/package-specifier';
import { isDeclarationFilename, resolveSpelledSource, runtimeExtensionOf, SPELLED_COMPATIBLE } from '#golem/path-identity';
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

test('resolvePathsAliasTarget normalizes Windows backslash base paths and rejects multi-star patterns', () => {
  // protects: G2.1d backslash baseUrl/pathsBasePath normalization and single-star pattern guard
  const projectSources = new Set(['/repo/app/src/guard.ts', '/repo/app/src/a/b.ts']);
  assert.equal(
    resolvePathsAliasTarget('@app/guard.js', { baseUrl: '\\repo\\app', paths: { '@app/*': ['./src/*'] } }, projectSources),
    '/repo/app/src/guard.ts',
  );
  assert.equal(
    resolvePathsAliasTarget('@app/a/b', { pathsBasePath: '/repo/app', paths: { '@app/*/*': ['./src/*/*'] } }, projectSources),
    undefined,
  );
});

test('packageSpecifier canonicalizes symlinked package roots, rejects multi-star exports, and readManifest invalidates on edit and ENOENT', t => {
  // protects: G2.1c canonical root comparison in packageSpecifier; G2.1d readManifest stat cache invalidation/ENOENT and multi-star exports guard
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'golem-pkg-spec-')));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const realPkg = path.join(tempDir, 'real-pkg');
  const linkedPkg = path.join(tempDir, 'linked-pkg');
  fs.mkdirSync(path.join(realPkg, 'dist/ok'), { recursive: true });
  fs.writeFileSync(path.join(realPkg, 'package.json'), JSON.stringify({
    name: '@acme/pkg',
    exports: {
      './a/*/b/*': './dist/a/*/b/*.js',
      './dup/*': './dist/dup/*/*.js',
      './ok/*': './dist/ok/*.js',
    },
  }));
  fs.writeFileSync(path.join(realPkg, 'dist/ok/a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(realPkg, 'dist/ok/b.js'), 'export const b = 2;\n');
  fs.mkdirSync(path.join(realPkg, 'dist/dup/foo'), { recursive: true });
  const dupMatchFile = path.join(realPkg, 'dist/dup/foo/foo.js');
  const dupMismatchFile = path.join(realPkg, 'dist/dup/foo/bar.js');
  fs.writeFileSync(dupMatchFile, 'export const foo = 1;\n');
  fs.writeFileSync(dupMismatchFile, 'export const bar = 2;\n');
  fs.symlinkSync(realPkg, linkedPkg, 'dir');

  // Same package reached via symlink vs real path must resolve as same-package even when consumerRoot is external.
  assert.deepEqual(
    packageSpecifier(path.join(realPkg, 'dist/ok/a.js'), path.join(linkedPkg, 'dist/ok/b.js'), path.join(tempDir, 'other-root')),
    { kind: 'same-package' },
  );

  // Consumer outside the package: valid single-star export matches, multi-star export is ignored.
  const consumerDir = path.join(tempDir, 'consumer');
  const consumer = path.join(consumerDir, 'index.js');
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'consumer' }));
  fs.writeFileSync(consumer, 'export {};\n');
  assert.deepEqual(
    packageSpecifier(path.join(realPkg, 'dist/ok/a.js'), consumer, consumerDir),
    { kind: 'package', specifier: '@acme/pkg/ok/a' },
  );
  assert.deepEqual(
    packageSpecifier(dupMatchFile, consumer, consumerDir),
    { kind: 'package', specifier: '@acme/pkg/dup/foo' },
  );
  assert.deepEqual(
    packageSpecifier(dupMismatchFile, consumer, consumerDir),
    { kind: 'unexported', packageName: '@acme/pkg', packageRoot: realPkg },
  );
  fs.mkdirSync(path.join(realPkg, 'dist/a/x/b'), { recursive: true });
  const multiStarFile = path.join(realPkg, 'dist/a/x/b/y.js');
  fs.writeFileSync(multiStarFile, 'export {};\n');
  assert.deepEqual(
    packageSpecifier(multiStarFile, consumer, consumerDir),
    { kind: 'unexported', packageName: '@acme/pkg', packageRoot: realPkg },
  );

  // readManifest cache invalidates on edit and deletes entry on ENOENT.
  const manifestFile = path.join(consumerDir, 'package.json');
  assert.equal(readManifest(manifestFile)?.name, 'consumer');
  fs.writeFileSync(manifestFile, JSON.stringify({ name: 'consumer-renamed', version: '2.0.0' }));
  assert.equal(readManifest(manifestFile)?.name, 'consumer-renamed');
  fs.rmSync(manifestFile);
  assert.equal(readManifest(manifestFile), undefined);
});

test('packageSpecifier resolves exports source condition for workspace .ts/.tsx/.mts/.cts files while enforcing conditional/array null exclusions and multi-entry precedence', t => {
  // protects: T-1140 / T-1141 dual source/types exports, runtime/array null exclusions, multi-pass precedence, and TS source vs declaration classification
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'golem-source-cond-')));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const pkgDir = path.join(tempDir, 'core');
  const consumerDir = path.join(tempDir, 'app');
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(pkgDir, 'dist/lib'), { recursive: true });
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@acme/core',
    exports: {
      // Source-only entry listed BEFORE runtime-backed dual entry must NOT shadow it.
      './raw/text': { source: './lib/text.ts' },
      // Earlier source entry must NOT shadow a later IMPORT_CONDITIONS entry.
      './alt/direct': { source: './lib/direct.ts', default: './dist/lib/alt-direct.js' },
      './direct': './lib/direct.js',
      './lib/text': {
        source: './lib/text.ts',
        types: './dist/lib/text.d.ts',
        default: './dist/lib/text.js',
      },
      './lib/button': {
        source: './lib/button.tsx',
        types: './dist/lib/button.d.ts',
        default: './dist/lib/button.js',
      },
      './lib/esm': {
        source: './lib/esm.mts',
        types: './dist/lib/esm.d.mts',
        default: './dist/lib/esm.mjs',
      },
      './lib/cjs': {
        source: './lib/cjs.cts',
        types: './dist/lib/cjs.d.cts',
        default: './dist/lib/cjs.cjs',
      },
      // Conditional runtime null exclusions (must NOT be bypassed by preceding `types`).
      './lib/cjs-only': {
        source: './lib/cjs-only.ts',
        types: './dist/lib/cjs-only.d.ts',
        import: null,
        require: './dist/lib/cjs-only.cjs',
      },
      './lib/default-null': {
        default: null,
        source: './lib/default-null.ts',
      },
      './lib/source-null': {
        source: null,
        types: './dist/lib/source-null.d.ts',
        default: './dist/lib/source-null.js',
      },
      // Array null and empty-array exclusions per Node PACKAGE_TARGET_RESOLVE.
      './lib/arr-null': [null, { source: './lib/arr-null.ts', default: './dist/lib/arr-null.js' }],
      './lib/arr-empty': [],
      './lib/internal-*': null,
      './lib/*': {
        source: './lib/*.ts',
        types: './dist/lib/*.d.ts',
        default: './dist/lib/*.js',
      },
    },
  }));

  const touch = (rel: string): string => {
    const full = path.join(pkgDir, rel);
    fs.writeFileSync(full, 'export {};\n');
    return full;
  };
  const srcText = touch('lib/text.ts');
  const dtsText = touch('dist/lib/text.d.ts');
  const srcDirect = touch('lib/direct.ts');
  const srcButton = touch('lib/button.tsx');
  const srcEsm = touch('lib/esm.mts');
  const dtsEsm = touch('dist/lib/esm.d.mts');
  const srcCjs = touch('lib/cjs.cts');
  const dtsCjs = touch('dist/lib/cjs.d.cts');
  const dtsCss = touch('lib/styles.d.css.ts');
  const srcInternal = touch('lib/internal-scan.ts');
  const srcCjsOnly = touch('lib/cjs-only.ts');
  const srcDefaultNull = touch('lib/default-null.ts');
  const srcSourceNull = touch('lib/source-null.ts');
  const srcArrNull = touch('lib/arr-null.ts');
  const srcArrEmpty = touch('lib/arr-empty.ts');

  fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'app' }));
  const consumerFile = path.join(consumerDir, 'index.ts');
  fs.writeFileSync(consumerFile, 'export {};\n');

  // Dual source/types/default resolution & multi-pass precedence (./lib/text beats earlier source-only ./raw/*).
  assert.deepEqual(packageSpecifier(srcText, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/text' });
  assert.deepEqual(packageSpecifier(dtsText, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/text' });
  // Pass 1 IMPORT_CONDITIONS (./direct) beats earlier source fallback (./alt/direct).
  assert.deepEqual(packageSpecifier(srcDirect, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/direct' });
  // .tsx, .mts, .cts workspace sources & .d.mts/.d.cts declarations resolve cleanly.
  assert.deepEqual(packageSpecifier(srcButton, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/button' });
  assert.deepEqual(packageSpecifier(srcEsm, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/esm' });
  assert.deepEqual(packageSpecifier(dtsEsm, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/esm' });
  assert.deepEqual(packageSpecifier(srcCjs, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/cjs' });
  assert.deepEqual(packageSpecifier(dtsCjs, consumerFile, consumerDir), { kind: 'package', specifier: '@acme/core/lib/cjs' });
  // Arbitrary declaration file (.d.css.ts) must NOT match `source` fallback.
  assert.deepEqual(packageSpecifier(dtsCss, consumerFile, consumerDir), { kind: 'unexported', packageName: '@acme/core', packageRoot: pkgDir });
  // Pattern, conditional runtime, source:null, array [null, ...], and empty-array [] exclusions must all stay unexported.
  for (const blocked of [srcInternal, srcCjsOnly, srcDefaultNull, srcSourceNull, srcArrNull, srcArrEmpty]) {
    assert.deepEqual(packageSpecifier(blocked, consumerFile, consumerDir), { kind: 'unexported', packageName: '@acme/core', packageRoot: pkgDir });
  }
});

test('path-identity helpers and emittedPathOf classify declarations, runtime extensions, spelled sources, and JSX preserve', () => {
  // protects: G2.2 path-identity leaf helpers and emittedPathOf
  assert.equal(isDeclarationFilename('a.d.ts'), true);
  assert.equal(isDeclarationFilename('a.d.mts'), true);
  assert.equal(isDeclarationFilename('a.d.cts'), true);
  assert.equal(isDeclarationFilename('styles.d.css.ts'), true);
  assert.equal(isDeclarationFilename('a.ts'), false);
  assert.equal(isDeclarationFilename('a.d.ts.map'), false);

  assert.equal(runtimeExtensionOf('a.ts'), '.js');
  assert.equal(runtimeExtensionOf('a.mts'), '.mjs');
  assert.equal(runtimeExtensionOf('a.cts'), '.cjs');
  assert.equal(runtimeExtensionOf('a.js'), '.js');
  assert.equal(runtimeExtensionOf('a.json'), '.json');
  assert.equal(runtimeExtensionOf('a.tsx'), undefined);
  assert.deepEqual(SPELLED_COMPATIBLE['.mjs'], ['.mts', '.mjs']);

  const existing = new Set(['/p/guard.ts', '/p/esm.mts', '/p/cjs.cts', '/p/bare.ts']);
  assert.equal(resolveSpelledSource('/p/guard.js', (p) => existing.has(p)), '/p/guard.ts');
  assert.equal(resolveSpelledSource('/p/esm.mjs', (p) => existing.has(p)), '/p/esm.mts');
  assert.equal(resolveSpelledSource('/p/cjs.cjs', (p) => existing.has(p)), '/p/cjs.cts');
  assert.equal(resolveSpelledSource('/p/bare', (p) => existing.has(p)), '/p/bare.ts');
  assert.equal(resolveSpelledSource('/p/missing.js', (p) => existing.has(p)), undefined);

  assert.equal(emittedPathOf('/p/a.ts', {}), '/p/a.js');
  assert.equal(emittedPathOf('/p/a.mts', {}), '/p/a.mjs');
  assert.equal(emittedPathOf('/p/a.cts', {}), '/p/a.cjs');
  assert.equal(emittedPathOf('/p/view.tsx', { jsx: 1 }), '/p/view.jsx');
  assert.equal(emittedPathOf('/p/view.tsx', {}), '/p/view.js');
  assert.equal(emittedPathOf('/p/types.d.ts', {}), '/p/types.d.ts');
});
