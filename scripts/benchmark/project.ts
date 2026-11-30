import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectKind } from './cases.js';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
const upstreamDirectory = path.join(root, 'scripts/benchmark/fixtures/upstream');
const featureDirectory = path.join(root, 'scripts/benchmark/fixtures/features');
/** The feature models and rules the benchmark shares with tests/serde-features.acceptance.ts; both read them as data. */
const sharedFeatureDirectory = path.join(root, 'tests/fixtures/models/serde-features/src');
const moneyYaml = path.join(root, 'tests/fixtures/models/serde-features/money.yaml');
const featureSources = [
  'payloads.ts',
  'features-class-transformer.models.ts', 'features-class-validator.models.ts',
  'comparison-features-golem.ts', 'comparison-features-golem-object.ts', 'union-dispatch.model.ts', 'union-dispatch.ts', 'runtime-paths.model.ts', 'runtime-paths.ts', 'http-paths.model.ts', 'http-paths.ts',
  'comparison-features-class-transformer.ts', 'comparison-features-class-validator.ts',
];
const sharedFeatureSources = ['feature-tags.ts', 'features.model.ts', 'features.iobject.model.ts', 'access-rules.ts'];

function golemYamlContent(profile: { readonly mobx: boolean; readonly validation: boolean }): string {
  const mobxBlock = profile.mobx ? '  extensions:\n    mobx: {}\n' : '';
  return `version: 1
validation: ${profile.validation}
ts-openapi:
  extensions:
    nest: {}
openapi-ts:
  sdks:
    - input: ./money.yaml
      output: ./src/sdk
      name: Payments
      mode: golem
${mobxBlock}model: {}
`;
}

/**
 * `extraFixtures` are directories copied into the project beside the upstream fixtures; the other benchmarks pass none.
 * `mobx` stands for `extensions: mobx: {}`: the MobX twins of the typia comparison need a project of their own.
 * `golemRoot` is the checkout whose built golem packages the project generates with and runs against: this checkout by
 * default, the base ref's export for the release check. The fixtures and the harness are always this checkout's.
 */
export function prepare(directory: string, kind: ProjectKind, extraFixtures: readonly string[] = [], mobx = false, golemRoot = root): string {
  const project = path.join(directory, kind);
  const src = path.join(project, 'src');
  cpSync(upstreamDirectory, src, { recursive: true });
  for (const extra of extraFixtures) cpSync(extra, src, { recursive: true });
  symlinkSync(path.join(golemRoot, 'node_modules'), path.join(project, 'node_modules'), 'dir');
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({
    private: true,
    type: 'module',
    dependencies: { '@exprtlabs/golem': '*' },
    devDependencies: {
      '@exprtlabs/golem-model': '*',
      '@exprtlabs/golem-openapi-ts': '*',
      '@exprtlabs/golem-ts-openapi': '*',
    },
  }));
  copyFileSync(moneyYaml, path.join(project, 'money.yaml'));
  copyFileSync(path.join(root, 'scripts/benchmark/fixture-contract.ts'), path.join(src, 'fixture-contract.ts'));
  for (const name of featureSources) copyFileSync(path.join(featureDirectory, name), path.join(src, name));
  for (const name of sharedFeatureSources) copyFileSync(path.join(sharedFeatureDirectory, name), path.join(src, name));

  const profile = { mobx, validation: kind !== 'plain' };
  writeFileSync(path.join(project, 'golem.yaml'), golemYamlContent(profile));

  const baseCompilerOptions = {
    target: 'ES2022',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    strict: true,
    skipLibCheck: true,
    lib: ['es2022', 'esnext.temporal'],
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    rootDir: 'src',
    outDir: 'build',
    types: ['node'],
  };
  writeFileSync(path.join(project, 'tsconfig.json'), JSON.stringify({
    compilerOptions: baseCompilerOptions,
    include: ['src/**/*.ts'],
  }));

  // 1. Run real `golem build`: generates SDK + .golem/models/, rewrites model<T>()/parse<T>()/stringify<T>()/validate<T>(), and emits build/ + build/__golem__/models/.
  execFileSync(
    process.execPath,
    [path.join(golemRoot, 'packages/golem/dist/bin/golem.js'), 'build', '-p', path.join(project, 'tsconfig.json')],
    { cwd: project, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
  );

  // 2. Compile Typia-transformed files into an isolated outDir and copy only the Typia JS outputs into build/ so Golem's rewritten files are never overwritten.
  const typiaFiles = ['typia.ts', 'typia.models.ts', ...(existsSync(path.join(src, 'typia-comparison.ts')) ? ['typia-comparison.ts'] : [])];
  writeFileSync(path.join(project, 'tsconfig.typia.json'), JSON.stringify({
    compilerOptions: {
      ...baseCompilerOptions,
      outDir: 'build-typia',
      plugins: [{ transform: 'typia/lib/transform' }],
    },
    include: typiaFiles.map(file => `src/${file}`),
  }));
  // The root keeps `ttsc` as a devDependency only for this call: typia's transform is a ttsc plugin. golem's own builds never use it.
  execFileSync(
    process.execPath,
    [path.join(root, 'node_modules/ttsc/lib/launcher/ttsc.js'), '-p', path.join(project, 'tsconfig.typia.json')],
    { cwd: project, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
  );
  for (const file of typiaFiles) {
    const js = file.replace(/\.ts$/, '.js');
    copyFileSync(path.join(project, 'build-typia', js), path.join(project, 'build', js));
  }

  return path.join(project, 'build/cases.js');
}

export function prepareProjects(directory: string, golemRoot = root): Record<ProjectKind, string> {
  return { plain: prepare(directory, 'plain', [], false, golemRoot), validating: prepare(directory, 'validating', [], false, golemRoot) };
}
