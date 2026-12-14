import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { IssueSource, LibError, LibErrorKind } from '@exprtlabs/golem/errors';
import { VALIDATION_KEYWORD, schemaForDescriptor } from '@exprtlabs/golem/internal/schema';
import { generate } from '@exprtlabs/golem-model/generator';
import { plan as modelPlan } from '@exprtlabs/golem-model/plan';
import { runBuild } from '#golem/build';
import { buildModelProject, createModelProject, writeModelSources } from './model-project.js';

function assertStringGuardFailure(
  fn: () => unknown,
  expectedMessage = 'Must not contain HTML markup or unsafe text',
): void {
  let caught: LibError | undefined;
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof LibError, `expected LibError, got ${String(error)}`);
    caught = error;
  }
  assert.ok(caught, 'expected validation failure');
  assert.equal(caught.kind, LibErrorKind.Validation);
  assert.equal(caught.issues[0].code, 'string_guard');
  assert.equal(caught.issues[0].source, IssueSource.Custom);
  assert.equal(caught.issues[0].message, expectedMessage);
}

test('model.stringGuard ingress mode (default): runtime behavior, TSerde overrides, Pick/Partial, fast-check string|null, zero-copy, sanity, and i18n', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-ingress-' });
  writeModelSources(project.sourceRoot, {
    'guards.ts': `import type { TSerde } from '@exprtlabs/golem/tags';

export let guardCalls = 0;
export function resetGuardCalls(): void {
  guardCalls = 0;
}
export function assertPlainText(value: string): boolean | string {
  guardCalls += 1;
  if (value === 'BAD_REASON') return 'Custom guard failure';
  return !value.includes('<');
}
export const idStr = (value: string): string => value;
export const trimStr = (value: string): string => value.trim();
export const encHtml = (value: string): string => value;
export const decHtml = (value: string): string => value;
export const encSecret = (value: string): string => value;
export const decSecret = (value: string): string => value;

export type SafeHtml = string & TSerde<typeof encHtml, typeof decHtml, { skipStringGuard: true }>;
export type SecretText = string & TSerde<typeof encSecret, typeof decSecret, { skipStringGuard: true }>;

export interface WrappedPayload {
  readonly title: string;
  readonly html: SafeHtml;
}
export const encWrapped = (value: WrappedPayload): { readonly title: string; readonly html: string } => value;
export const decWrapped = (value: { readonly title: string; readonly html: SafeHtml }): WrappedPayload => value;
export const isUpper = (value: string): boolean => value === value.toUpperCase();
export const encNullableHtml = (value: string | null): string | null => value;
export const decNullableHtml = (value: string | null): string | null => value;
export type NullableSafeHtml = (string | null) & TSerde<typeof encNullableHtml, typeof decNullableHtml, { skipStringGuard: true }>;
export const encNullableTrim = (value: string | null): string | null => value;
export const decNullableTrim = (value: string | null): string | null => (value === null ? null : value.trim());
`,
    'models.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
import type { Discriminator, SerdeTagOptions, TSerde, TValidation } from '@exprtlabs/golem/tags';
import {
  decHtml,
  decNullableTrim,
  decWrapped,
  encHtml,
  encNullableTrim,
  encWrapped,
  idStr,
  isUpper,
  trimStr,
  type NullableSafeHtml,
  type SafeHtml,
  type SecretText,
  type WrappedPayload,
} from './guards.js';

type Trimmed = string & TSerde<typeof idStr, typeof trimStr>;
type CustomText<O extends SerdeTagOptions> = string & TSerde<typeof encHtml, typeof decHtml, O>;

export type TPlainModel = IModel<{
  title: string;
  opt?: string;
  nullable: string | null;
  tags: string[];
  meta: Record<string, string>;
  pair: [string, number];
  choice: string | number;
  status: 'open' | 'closed';
  createdAt: Date;
}>;
export class PlainModel extends model<TPlainModel>() {}

export type TNullableFastModel = IModel<{
  title: string;
  nullable: string | null;
}>;
export class NullableFastModel extends model<TNullableFastModel>() {}

export type TSerdeModel = IModel<{
  trimmed: Trimmed;
  html: SafeHtml;
  secret: SecretText;
  wrapped: WrappedPayload & TSerde<typeof encWrapped, typeof decWrapped>;
  genericOpt: CustomText<{ skipStringGuard: true }>;
  nullableHtml: NullableSafeHtml;
  nullableTrimmed: (string | null) & TSerde<typeof encNullableTrim, typeof decNullableTrim>;
}>;
export class SerdeModel extends model<TSerdeModel>() {}

export type TPickedModel = IModel<
  Pick<TSerdeModel, 'html' | 'trimmed'> & Partial<Pick<TSerdeModel, 'secret'>>
>;
export class PickedModel extends model<TPickedModel>() {}

export type TExplicitValModel = IModel<{
  code: string & TValidation<typeof isUpper>;
}>;
export class ExplicitValModel extends model<TExplicitValModel>() {}

export type TTrimmedChild = IModel<{ kind: 'child'; title: Trimmed }>;
export class TrimmedChild extends model<TTrimmedChild>() {}

export type TOtherChild = IModel<{ kind: 'other'; count: number }>;
export class OtherChild extends model<TOtherChild>() {}

export type TRefContainerModel = IModel<{
  choice: (TrimmedChild | OtherChild) & Discriminator<'kind'>;
  pair: [string, TrimmedChild];
}>;
export class RefContainerModel extends model<TRefContainerModel>() {}
`,
  });

  fs.writeFileSync(
    path.join(project.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard: ./src/guards.ts#assertPlainText\n  issueMessages: {}\n',
  );
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  // Zero-copy & two-pass fast-check verification on generated validators.
  const validatorsSource = fs.readFileSync(
    path.join(project.root, '.golem/models/models.validators.generated.ts'),
    'utf8',
  );
  assert.doesNotMatch(validatorsSource, /TPlainModel_model_only/, 'PlainModel must not emit a #model-only validator');
  assert.match(validatorsSource, /export const structure_TNullableFastModel\w*_wire\b/, 'expected two-pass structure_ check for NullableFastModel');
  assert.match(validatorsSource, /export function predicates_TNullableFastModel\w*_wire\(/, 'expected two-pass predicates_ check for NullableFastModel');
  assert.match(validatorsSource, /const discard\d+: [^=]+= \[\];/, 'expected shared module-level discard array');
  assert.match(validatorsSource, /\w+ === null \? true : typeof \w+ === 'string' \? f\d+\(\w+, p, discard\d+, false(?:, s)?\) : false/, 'expected typeDispatch to elide null to true and pass shared discard array without [] allocation');

  // i18n scan file emits shared golem.string_guard and explicit TValidation keys, but no per-field .custom for plain strings.
  const scanSource = fs.readFileSync(
    path.join(project.root, '.golem/models/issue-messages.generated.ts'),
    'utf8',
  );
  assert.ok(scanSource.includes('"golem.string_guard"'), 'scan file includes golem.string_guard');
  assert.ok(scanSource.includes('"TExplicitValModel.code.custom"'), 'scan file includes explicit TValidation key');
  assert.equal(scanSource.includes('"TPlainModel.title.custom"'), false, 'plain string field must not emit .custom key');

  const guardsModule = await import(pathToFileURL(path.join(project.root, 'build/guards.js')).href) as {
    readonly guardCalls: number;
    readonly resetGuardCalls: () => void;
  };
  const modelsModule = await import(pathToFileURL(path.join(project.root, 'build/models.model.js')).href) as {
    readonly PlainModel: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      parse(text: string, options?: { readonly validate?: boolean | 'sanity' }): Record<string, unknown>;
      stringify(value: Record<string, unknown>): string;
      toWireFormat(value: Record<string, unknown>): Record<string, unknown>;
      validate(value: unknown): boolean;
      assert(value: unknown): Record<string, unknown>;
    };
    readonly SerdeModel: {
      parse(text: string): Record<string, unknown>;
    };
    readonly PickedModel: {
      parse(text: string): Record<string, unknown>;
    };
    readonly RefContainerModel: {
      parse(text: string): {
        readonly choice: { readonly kind: 'child'; readonly title: string } | { readonly kind: 'other'; readonly count: number };
        readonly pair: readonly [string, { readonly kind: 'child'; readonly title: string }];
      };
    };
  };

  const validPlain = {
    title: 'Hello',
    opt: 'world',
    nullable: 'ok',
    tags: ['alpha'],
    meta: { k: 'v' },
    pair: ['left', 1],
    choice: 'pick',
    status: 'open',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  // Clean values pass; status literal and Date string never fail stringGuard.
  const parsedClean = modelsModule.PlainModel.parse(JSON.stringify(validPlain));
  assert.equal(parsedClean.title, 'Hello');
  assert.equal(parsedClean.status, 'open');

  // nullable: null passes without invoking assertPlainText on null (and status/createdAt are not guarded).
  guardsModule.resetGuardCalls();
  const parsedNull = modelsModule.PlainModel.parse(JSON.stringify({
    ...validPlain,
    opt: undefined,
    nullable: null,
    tags: [],
    meta: {},
    choice: 42,
  }));
  assert.equal(parsedNull.nullable, null);
  // Only `title` and `pair[0]` are non-null strings here.
  assert.equal(guardsModule.guardCalls, 2);

  // Non-union string positions reject `<script>` with code: 'string_guard'.
  const unsafeDirectPayloads: readonly Record<string, unknown>[] = [
    { ...validPlain, title: '<script>' },
    { ...validPlain, opt: '<script>' },
    { ...validPlain, tags: ['<script>'] },
    { ...validPlain, meta: { k: '<script>' } },
    { ...validPlain, pair: ['<script>', 1] },
  ];
  for (const payload of unsafeDirectPayloads) {
    assertStringGuardFailure(() => modelsModule.PlainModel.parse(JSON.stringify(payload)));
  }
  // Union string positions (`string | null`, `string | number`) reject `<script>` with a union issue at the field path.
  for (const [field, payload] of [
    ['nullable', { ...validPlain, nullable: '<script>' }],
    ['choice', { ...validPlain, choice: '<script>' }],
  ] as const) {
    assert.throws(
      () => modelsModule.PlainModel.parse(JSON.stringify(payload)),
      (error: unknown) => {
        assert.ok(error instanceof LibError && error.kind === LibErrorKind.Validation);
        assert.equal(error.issues[0]?.code, 'union');
        assert.deepEqual(error.issues[0]?.path, [field]);
        return true;
      },
    );
  }

  // Explicit string reason from guard overrides default English text.
  assertStringGuardFailure(
    () => modelsModule.PlainModel.parse(JSON.stringify({ ...validPlain, title: 'BAD_REASON' })),
    'Custom guard failure',
  );

  // Ingress-only mode: egress and model-side validate/assert accept legacy unsafe strings.
  const legacy = new modelsModule.PlainModel({
    ...validPlain,
    title: '<b>legacy</b>',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  assert.equal(modelsModule.PlainModel.validate(legacy), true);
  assert.equal(modelsModule.PlainModel.assert(legacy).title, '<b>legacy</b>');
  assert.equal(modelsModule.PlainModel.toWireFormat(legacy).title, '<b>legacy</b>');
  assert.ok(modelsModule.PlainModel.stringify(legacy).includes('<b>legacy</b>'));

  // Sanity level skips stringGuard on ingress.
  const sanityParsed = modelsModule.PlainModel.parse(
    JSON.stringify({ ...validPlain, title: '<b>legacy</b>' }),
    { validate: 'sanity' },
  );
  assert.equal(sanityParsed.title, '<b>legacy</b>');

  // SerdeModel: normal TSerde runs stringGuard post-decode; skipStringGuard: true skips it; object wire guards plain fields only.
  const validSerde = {
    trimmed: '  ok  ',
    html: '<b>ok</b>',
    secret: 'p<a$s',
    wrapped: { title: 'ok', html: '<b>ok</b>' },
    genericOpt: '<b>ok</b>',
    nullableHtml: '<b>ok</b>',
    nullableTrimmed: '  ok  ',
  };
  const parsedSerde = modelsModule.SerdeModel.parse(JSON.stringify(validSerde));
  assert.equal(parsedSerde.trimmed, 'ok');
  assert.equal(parsedSerde.html, '<b>ok</b>');
  assert.equal(parsedSerde.secret, 'p<a$s');
  assert.equal(parsedSerde.genericOpt, '<b>ok</b>');
  assert.equal(parsedSerde.nullableHtml, '<b>ok</b>');
  assert.equal(parsedSerde.nullableTrimmed, 'ok');

  const parsedNullSerde = modelsModule.SerdeModel.parse(JSON.stringify({
    ...validSerde,
    nullableHtml: null,
    nullableTrimmed: null,
  }));
  assert.equal(parsedNullSerde.nullableHtml, null);
  assert.equal(parsedNullSerde.nullableTrimmed, null);

  assert.throws(
    () => modelsModule.SerdeModel.parse(JSON.stringify({ ...validSerde, nullableTrimmed: '  <b>x</b>  ' })),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation,
  );
  assertStringGuardFailure(() => modelsModule.SerdeModel.parse(JSON.stringify({ ...validSerde, trimmed: '  <b>x</b>  ' })));
  assertStringGuardFailure(() => modelsModule.SerdeModel.parse(JSON.stringify({
    ...validSerde,
    wrapped: { title: '<b>bad</b>', html: '<b>ok</b>' },
  })));

  // PickedModel: skipStringGuard survives Pick and Partial via checker-only path; trimmed still enforces guard.
  const parsedPicked = modelsModule.PickedModel.parse(JSON.stringify({
    html: '<b>ok</b>',
    trimmed: '  ok  ',
    secret: 'p<a$s',
  }));
  assert.equal(parsedPicked.html, '<b>ok</b>');
  assert.equal(parsedPicked.trimmed, 'ok');
  assert.equal(parsedPicked.secret, 'p<a$s');
  assertStringGuardFailure(() => modelsModule.PickedModel.parse(JSON.stringify({
    html: '<b>ok</b>',
    trimmed: '  <b>bad</b>  ',
  })));

  // RefContainerModel: referenced model with TSerde inside union and tuple enforces post-decode stringGuard.
  const parsedRef = modelsModule.RefContainerModel.parse(JSON.stringify({
    choice: { kind: 'child', title: '  ok  ' },
    pair: ['ok', { kind: 'child', title: '  ok  ' }],
  }));
  assert.equal(parsedRef.choice.kind, 'child');
  if (parsedRef.choice.kind === 'child') {
    assert.equal(parsedRef.choice.title, 'ok');
  }
  assert.equal(parsedRef.pair[1].title, 'ok');
  assert.throws(
    () => modelsModule.RefContainerModel.parse(JSON.stringify({
      choice: { kind: 'child', title: '  <script>  ' },
      pair: ['ok', { kind: 'child', title: '  ok  ' }],
    })),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation,
  );
  assert.throws(
    () => modelsModule.RefContainerModel.parse(JSON.stringify({
      choice: { kind: 'other', count: 1 },
      pair: ['ok', { kind: 'child', title: '  <script>  ' }],
    })),
    (error: unknown) => error instanceof LibError && error.kind === LibErrorKind.Validation,
  );
});

test('model.stringGuard applyOn: "both": enforces guard on ingress and egress while skipping skipStringGuard and Date', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-both-' });
  writeModelSources(project.sourceRoot, {
    'guards.ts': `import type { TSerde } from '@exprtlabs/golem/tags';
export const assertPlainText = (value: string): boolean => !value.includes('<');
export const idStr = (value: string): string => value;
export type SafeHtml = string & TSerde<typeof idStr, typeof idStr, { skipStringGuard: true }>;
`,
    'both.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
import type { SafeHtml } from './guards.js';

export type TBothModel = IModel<{
  title: string;
  html: SafeHtml;
  createdAt: Date;
}>;
export class BothModel extends model<TBothModel>() {}
`,
  });
  fs.writeFileSync(
    path.join(project.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard:\n    fn: ./src/guards.ts#assertPlainText\n    applyOn: both\n',
  );
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  const { BothModel } = await import(pathToFileURL(path.join(project.root, 'build/both.model.js')).href) as {
    readonly BothModel: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      parse(text: string): Record<string, unknown>;
      fromWireFormat(wire: unknown): Record<string, unknown>;
      stringify(value: Record<string, unknown>): string;
      toWireFormat(value: Record<string, unknown>): Record<string, unknown>;
      validate(value: unknown): boolean;
      assert(value: unknown): Record<string, unknown>;
    };
  };

  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const badWire = { title: '<b>bad</b>', html: '<b>ok</b>', createdAt: createdAt.toISOString() };
  assertStringGuardFailure(() => BothModel.parse(JSON.stringify(badWire)));
  assertStringGuardFailure(() => BothModel.fromWireFormat(badWire));

  const badInstance = new BothModel({ title: '<b>bad</b>', html: '<b>ok</b>', createdAt });
  assert.equal(BothModel.validate(badInstance), false);
  assertStringGuardFailure(() => BothModel.assert(badInstance));
  assertStringGuardFailure(() => BothModel.stringify(badInstance));
  assertStringGuardFailure(() => BothModel.toWireFormat(badInstance));

  const cleanWire = { title: 'ok', html: '<b>ok</b>', createdAt: createdAt.toISOString() };
  const parsed = BothModel.parse(JSON.stringify(cleanWire));
  assert.equal(parsed.html, '<b>ok</b>');
  assert.equal(BothModel.fromWireFormat(cleanWire).html, '<b>ok</b>');

  const cleanInstance = new BothModel({ title: 'ok', html: '<b>ok</b>', createdAt });
  assert.equal(BothModel.validate(cleanInstance), true);
  assert.equal(BothModel.assert(cleanInstance).html, '<b>ok</b>');
  assert.equal(BothModel.toWireFormat(cleanInstance).html, '<b>ok</b>');
  assert.ok(BothModel.stringify(cleanInstance).includes('<b>ok</b>'));
});

test('negative & non-monotone constraint shielding (Not, IfThenElse, OneOf, Contains/MaxContains<0>)', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-shield-' });
  writeModelSources(project.sourceRoot, {
    'guards.ts': `import type { TSerde } from '@exprtlabs/golem/tags';
export const assertPlainText = (value: string): boolean => !value.includes('<');
export const idStr = (value: string): string => value;
export type SafeHtml = string & TSerde<typeof idStr, typeof idStr, { skipStringGuard: true }>;
`,
    'shielded.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
import type { Contains, IfThenElse, MaxContains, MinContains, Minimum, Not, OneOf, Pattern } from '@exprtlabs/golem/tags';
import type { SafeHtml } from './guards.js';

export type TShieldedModel = IModel<{
  notForbidden: SafeHtml & Not<string & Pattern<'^<bad>$'>>;
  conditional: { kind: SafeHtml; count: number } & IfThenElse<
    { kind: string & Pattern<'^<vip>$'> },
    { count: number & Minimum<10> }
  >;
  oneOfValue: SafeHtml & OneOf<[string & Pattern<'^<dup>$'>, SafeHtml & Pattern<'^<dup>$'>, SafeHtml & Pattern<'^ok$'>]>;
  blockedList: SafeHtml[] & Contains<string & Pattern<'^<bad>$'>> & MinContains<0> & MaxContains<0>;
}>;
export class ShieldedModel extends model<TShieldedModel>() {}
`,
  });
  fs.writeFileSync(
    path.join(project.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard: ./src/guards.ts#assertPlainText\n',
  );
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  const { ShieldedModel } = await import(pathToFileURL(path.join(project.root, 'build/shielded.model.js')).href) as {
    readonly ShieldedModel: {
      parse(text: string, options?: { readonly validate?: boolean | 'sanity' }): Record<string, unknown>;
    };
  };

  const baseline = {
    notForbidden: '<b>ok</b>',
    conditional: { kind: '<vip>', count: 12 },
    oneOfValue: 'ok',
    blockedList: ['<b>ok</b>'],
  };
  assert.equal(ShieldedModel.parse(JSON.stringify(baseline)).oneOfValue, 'ok');

  // Verify each shielded operator rejects unsafe strings rather than inverting due to stringGuard:
  assert.throws(
    () => ShieldedModel.parse(JSON.stringify({ ...baseline, notForbidden: '<bad>' })),
    (error: unknown) => error instanceof LibError && error.issues.some((i) => i.code === 'not'),
  );
  assert.throws(
    () => ShieldedModel.parse(JSON.stringify({ ...baseline, conditional: { kind: '<vip>', count: 1 } })),
    (error: unknown) => error instanceof LibError && error.issues.some((i) => i.code === 'tooSmall'),
  );
  assert.throws(
    () => ShieldedModel.parse(JSON.stringify({ ...baseline, oneOfValue: '<dup>' })),
    (error: unknown) => error instanceof LibError && error.issues.some((i) => i.code === 'union' && i.matched === 2),
  );
  assert.throws(
    () => ShieldedModel.parse(JSON.stringify({ ...baseline, blockedList: ['<bad>'] })),
    (error: unknown) => error instanceof LibError && error.issues.some((i) => i.code === 'tooBig'),
  );

  // Sanity validation still enforces structural checks without dropping them.
  assert.throws(
    () => ShieldedModel.parse(JSON.stringify({ ...baseline, conditional: { kind: '<vip>', count: 'bad' } }), { validate: 'sanity' }),
    (error: unknown) => error instanceof LibError && error.issues.some((i) => i.code === 'type'),
  );
});

test('OpenAPI codecId parity, clean portable schemas, and golem-mode SDK exclusion', async (t) => {
  // 1. OpenAPI / model codec-keys.json parity with stringGuard on vs off.
  const projectOff = createModelProject(t, { prefix: 'golem-sg-parity-off-' });
  const projectOn = createModelProject(t, { prefix: 'golem-sg-parity-on-' });
  const paritySources = {
    'guards.ts': 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
    'item.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
export type TItem = IObject<{ title: string; tags: string[]; createdAt: Date }>;
`,
  };
  writeModelSources(projectOff.sourceRoot, paritySources);
  writeModelSources(projectOn.sourceRoot, paritySources);

  const resOff = generate({ root: projectOff.root, profile: { validation: true } });
  const resOn = generate({
    root: projectOn.root,
    profile: { validation: true },
    stringGuard: { module: './src/guards.ts', exportName: 'assertPlainText', applyOn: 'both' },
  });
  const keysOff = resOff.artifacts.find((a) => a.path.endsWith('codec-keys.json'));
  const keysOn = resOn.artifacts.find((a) => a.path.endsWith('codec-keys.json'));
  assert.ok(keysOff && keysOn, 'codec-keys.json emitted for both runs');
  assert.equal(keysOn.content, keysOff.content, 'codec-keys.json must be identical regardless of stringGuard');

  // 2. Portable schema emits clean { type: 'string' } without executable validation keyword.
  const portableSchema = schemaForDescriptor(
    { kind: 'string' },
    {
      portable: true,
      executableBindings: true,
      representation: 'wire',
      stringGuardId: 'src/guards.ts#assertPlainText',
      stringGuardApplyOn: 'both',
    },
  );
  assert.deepEqual(portableSchema, { type: 'string' });

  const runtimeSchema = schemaForDescriptor(
    { kind: 'string' },
    {
      portable: false,
      executableBindings: true,
      representation: 'wire',
      stringGuardId: 'src/guards.ts#assertPlainText',
      stringGuardApplyOn: 'ingress',
    },
  );
  assert.ok(
    typeof runtimeSchema === 'object' && runtimeSchema !== null && VALIDATION_KEYWORD in runtimeSchema,
    'non-portable wire schema attaches stringGuard validation keyword',
  );

  // 3. Golem-mode SDK compiled beside an authored model does NOT apply stringGuard to SDK operations.
  const sdkProject = createModelProject(t, { prefix: 'golem-sg-sdk-' });
  fs.writeFileSync(
    path.join(sdkProject.root, 'api.json'),
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Notes', version: '1' },
      paths: {
        '/notes': {
          post: {
            operationId: 'createNote',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Note' } } },
            },
            responses: {
              200: {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Note' } } },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Note: {
            type: 'object',
            required: ['body'],
            properties: { body: { type: 'string' } },
          },
        },
      },
    }),
  );
  writeModelSources(sdkProject.sourceRoot, {
    'guards.ts': 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
    'local.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
export type TLocalNote = IModel<{ body: string }>;
export class LocalNote extends model<TLocalNote>() {}
`,
  });
  fs.writeFileSync(
    path.join(sdkProject.root, 'golem.yaml'),
    [
      'version: 1',
      'openapi-ts:',
      '  sdks:',
      '    - input: api.json',
      '      output: src/sdk',
      '      name: Notes',
      '      mode: golem',
      'model:',
      '  stringGuard: ./src/guards.ts#assertPlainText',
      '',
    ].join('\n'),
  );
  const sdkBuild = await buildModelProject(sdkProject.root);
  assert.equal(sdkBuild.code, 0, sdkBuild.stderr);

  const { LocalNote } = await import(pathToFileURL(path.join(sdkProject.root, 'build/local.model.js')).href) as {
    readonly LocalNote: { parse(text: string): Record<string, unknown> };
  };
  assertStringGuardFailure(() => LocalNote.parse(JSON.stringify({ body: '<b>bad</b>' })));

  const { NotesClient } = await import(pathToFileURL(path.join(sdkProject.root, 'build/sdk/index.js')).href) as {
    readonly NotesClient: new (options: {
      readonly baseUrl: string;
      readonly fetchImpl: typeof fetch;
    }) => {
      createNote(): {
        execute(input: { readonly body: { readonly body: string } }): Promise<{ readonly body: { readonly body: string } }>;
      };
    };
  };
  const client = new NotesClient({
    baseUrl: 'https://example.test',
    fetchImpl: async () => new Response(JSON.stringify({ body: '<b>from-api</b>' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });
  const response = await client.createNote().execute({ body: { body: '<b>to-api</b>' } });
  assert.equal(response.body.body, '<b>from-api</b>');
});

test('config validation & compile-time diagnostics (RUNM1094, RUNM1065, RUNM1088, RUNM1095, RUNM1089, RUNM1042)', (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-diags-' });
  const declareWith = (stringGuard: unknown) => modelPlan.declare({
    configFile: path.join(project.root, 'golem.yaml'),
    directory: project.root,
    tsconfig: path.join(project.root, 'tsconfig.json'),
    profile: { validation: true, allowAny: false, unknownFormats: 'error' },
    block: { stringGuard },
  })[0].options;

  // 1. modelPlan.declare config validation.
  assert.equal(declareWith(false).stringGuard, undefined);
  assert.deepEqual(declareWith('./src/guards.ts#assertPlainText').stringGuard, {
    module: './src/guards.ts',
    exportName: 'assertPlainText',
    applyOn: 'ingress',
  });
  assert.deepEqual(declareWith({ fn: './src/guards.ts#assertPlainText', applyOn: 'both' }).stringGuard, {
    module: './src/guards.ts',
    exportName: 'assertPlainText',
    applyOn: 'both',
  });
  for (const invalid of [
    './src/guards.ts',
    './src/guards.ts#123bad',
    { fn: './src/guards.ts#ok', extra: 1 },
    { fn: './src/guards.ts#ok', applyOn: 'egress' },
    true,
    123,
  ]) {
    assert.throws(() => declareWith(invalid), `expected invalid stringGuard config to throw: ${JSON.stringify(invalid)}`);
  }

  // 2. RUNM1094, RUNM1065, RUNM1088 on guard target/signature.
  fs.mkdirSync(path.join(project.root, 'outside'), { recursive: true });
  fs.writeFileSync(path.join(project.root, 'outside/guard.ts'), 'export const ok = (s: string): boolean => s.length > 0;\n');
  writeModelSources(project.sourceRoot, {
    'bad-guards.ts': `export async function asyncGuard(s: string): Promise<boolean> { return s.length > 0; }
export function twoParams(a: string, b: string): boolean { return a.length + b.length > 0; }
export function defaultFirstRequiredSecond(a: string = '', policy: string): boolean { return a.length + policy.length > 0; }
export function numParam(n: number): boolean { return n > 0; }
export function numReturn(s: string): number { return s.length; }
export function $v0(s: string): boolean { return s.length > 0; }
`,
    'decl-guard.d.ts': 'export declare function declGuard(value: string): boolean;\n',
    'item.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
export function guardInModel(value: string): boolean { return value.length > 0; }
export type TItem = IObject<{ name: string }>;
`,
  });

  const runGuard = (module: string, exportName: string) => generate({
    root: project.root,
    profile: { validation: true },
    stringGuard: { module, exportName, applyOn: 'ingress' },
  });

  for (const [mod, exp] of [
    ['./src/missing.ts', 'ok'],
    ['./src/bad-guards.ts', 'nope'],
    ['./src/bad-guards.ts', 'asyncGuard'],
    ['./src/bad-guards.ts', 'twoParams'],
    ['./src/bad-guards.ts', 'defaultFirstRequiredSecond'],
    ['./src/bad-guards.ts', 'numParam'],
    ['./src/bad-guards.ts', 'numReturn'],
    ['./src/decl-guard.d.ts', 'declGuard'],
    ['./outside/guard.ts', 'ok'],
  ] as const) {
    assert.throws(() => runGuard(mod, exp), /RUNM1094/, `expected RUNM1094 for ${mod}#${exp}`);
  }
  assert.throws(() => runGuard('./src/item.model.ts', 'guardInModel'), /RUNM1065/);
  assert.throws(() => runGuard('./src/bad-guards.ts', '$v0'), /RUNM1088/);

  // 3. RUNM1095, RUNM1089, RUNM1042 on TSerde options and string | TSerde unions.
  const helperCode = `import type { TSerde } from '@exprtlabs/golem/tags';
export const idStr = (s: string): string => s;
export const encNum = (n: number): boolean => n !== 0;
export const decNum = (b: boolean): number => (b ? 1 : 0);
export type SafeHtml = string & TSerde<typeof idStr, typeof idStr, { skipStringGuard: true }>;
export type NumSerde = number & TSerde<typeof encNum, typeof decNum>;
`;
  const checkModelError = (modelBody: string, pattern: RegExp, label: string) => {
    const p = createModelProject(t, { prefix: 'golem-sg-tag-err-' });
    writeModelSources(p.sourceRoot, { 'helpers.ts': helperCode, 'bad.model.ts': modelBody });
    assert.throws(() => generate({ root: p.root, profile: { validation: true } }), pattern, label);
  };

  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { SafeHtml } from './helpers.js';
export type TBad = IObject<{ body: string | SafeHtml }>;
`,
    /RUNM1095/,
    'direct string | SafeHtml union',
  );
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { SafeHtml } from './helpers.js';
type U = string | SafeHtml;
export type TBad = IObject<{ body: U }>;
`,
    /RUNM1095/,
    'aliased string | SafeHtml union',
  );
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { SafeHtml } from './helpers.js';
export type TBad = IObject<{ body: (string | SafeHtml) | null }>;
`,
    /RUNM1095/,
    'nullable (string | SafeHtml) | null union',
  );
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { idStr } from './helpers.js';
export type TBad = IObject<{ body: string & TSerde<typeof idStr, typeof idStr, { skipStringGuard: boolean }> }>;
`,
    /RUNM1089/,
    'wide boolean skipStringGuard',
  );
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { SerdeTagOptions, TSerde } from '@exprtlabs/golem/tags';
import { idStr } from './helpers.js';
type BadOpts = SerdeTagOptions & { readonly unknownKey: true };
export type TBad = IObject<{ body: string & TSerde<typeof idStr, typeof idStr, BadOpts> }>;
`,
    /RUNM1089/,
    'unknown TSerde option key',
  );
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { idStr } from './helpers.js';
export type TBad = IObject<{
  body: string
    & TSerde<typeof idStr, typeof idStr, { skipStringGuard: true }>
    & TSerde<typeof idStr, typeof idStr, { skipStringGuard: false }>;
}>;
`,
    /RUNM1042/,
    'conflicting skipStringGuard on same field intersection',
  );

  // Valid unions with SafeHtml and non-string TSerde do not trigger RUNM1095.
  const okUnionProject = createModelProject(t, { prefix: 'golem-sg-union-ok-' });
  writeModelSources(okUnionProject.sourceRoot, {
    'helpers.ts': helperCode,
    'ok.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
import type { NumSerde, SafeHtml } from './helpers.js';
export type TOk = IObject<{
  a: SafeHtml | null;
  b: SafeHtml | undefined;
  c: string | number;
  d: NumSerde | null;
}>;
`,
  });
  const okRes = generate({ root: okUnionProject.root, profile: { validation: true } });
  assert.ok(okRes.artifacts.length > 0);
  // Non-string TSerde unioned with string does not false-positive RUNM1095 (reaches RUNM1082 union conversion check).
  checkModelError(
    `import type { IObject } from '@exprtlabs/golem/model';
import type { NumSerde } from './helpers.js';
export type TNonStringSerdeUnion = IObject<{ d: string | NumSerde }>;
`,
    /RUNM1082/,
    'non-string TSerde union does not trigger RUNM1095',
  );
});

test('bare package specifier loading (unimported by models) & golem build relative guard verification', async (t) => {
  // 1. Bare package specifier not imported by any model file.
  const pkgProject = createModelProject(t, { prefix: 'golem-sg-pkg-' });
  const pkgDir = path.join(pkgProject.root, 'node_modules/@test-pkg/guards');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@test-pkg/guards',
      type: 'module',
      exports: {
        './text': {
          types: './text.d.ts',
          default: './text.js',
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(pkgDir, 'text.d.ts'),
    'export declare function assertPlainText(value: string): boolean | string;\n',
  );
  fs.writeFileSync(
    path.join(pkgDir, 'text.js'),
    'export function assertPlainText(value) { return !value.includes("<"); }\n',
  );
  writeModelSources(pkgProject.sourceRoot, {
    'note.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
export type TNote = IObject<{ title: string }>;
`,
  });
  const pkgGen = generate({
    root: pkgProject.root,
    profile: { validation: true },
    stringGuard: { module: '@test-pkg/guards/text', exportName: 'assertPlainText', applyOn: 'ingress' },
  });
  const pkgValidators = pkgGen.artifacts.find((a) => a.path.endsWith('models.validators.generated.ts'));
  assert.ok(pkgValidators, 'validators emitted for bare package stringGuard');
  assert.match(pkgValidators.content, /from ["']@test-pkg\/guards\/text["']/);

  // 2. runBuild succeeds for relative guard inside src/ and executes emitted dist/ JS.
  const buildOk = createModelProject(t, { prefix: 'golem-sg-build-ok-', outDir: 'dist' });
  writeModelSources(buildOk.sourceRoot, {
    'guards.ts': 'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
    'note.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
export type TNote = IModel<{ title: string }>;
export class Note extends model<TNote>() {}
`,
  });
  const okConfig = path.join(buildOk.root, 'golem.yaml');
  fs.writeFileSync(okConfig, 'version: 1\nmodel:\n  stringGuard: ./src/guards.ts#assertPlainText\n');
  const buildOutcome = await runBuild({ watch: false, config: okConfig });
  assert.equal(buildOutcome.exitCode, 0);

  const { Note } = await import(pathToFileURL(path.join(buildOk.root, 'dist/note.model.js')).href) as {
    readonly Note: { parse(text: string): { readonly title: string } };
  };
  assert.equal(Note.parse(JSON.stringify({ title: 'safe' })).title, 'safe');
  assertStringGuardFailure(() => Note.parse(JSON.stringify({ title: '<b>bad</b>' })));

  // 3. runBuild rejects relative guard outside emitted tsconfig sources with RUNM1094.
  const buildBad = createModelProject(t, { prefix: 'golem-sg-build-bad-', outDir: 'dist' });
  fs.mkdirSync(path.join(buildBad.root, 'outside'), { recursive: true });
  fs.writeFileSync(
    path.join(buildBad.root, 'outside/guards.ts'),
    'export const assertPlainText = (value: string): boolean => !value.includes("<");\n',
  );
  writeModelSources(buildBad.sourceRoot, {
    'note.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
export type TNote = IModel<{ title: string }>;
export class Note extends model<TNote>() {}
`,
  });
  const badConfig = path.join(buildBad.root, 'golem.yaml');
  fs.writeFileSync(badConfig, 'version: 1\nmodel:\n  stringGuard: ./outside/guards.ts#assertPlainText\n');
  await assert.rejects(runBuild({ watch: false, config: badConfig }), /RUNM1094/);
});

test('non-scalar TSerde stringGuard bypasses, skipStringGuard subtrees, residual constraint walking, and explicit custom vs string_guard issue codes', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-t1130-' });
  writeModelSources(project.sourceRoot, {
    'guards.ts': `import type { TSerde } from '@exprtlabs/golem/tags';

export function assertPlainText(value: string): boolean {
  return !value.includes('<');
}
export const idStr = (value: string): string => value;
export const decodeExpand = (value: string): string => value.replace('ESC', '<script>');
export const encodeExpand = (value: string): string => value;

export type SafeHtml = string & TSerde<typeof idStr, typeof idStr, { skipStringGuard: true }>;

export interface InnerBox {
  readonly label: string;
}
export const encBox = (value: InnerBox): InnerBox => value;
export const decBox = (value: InnerBox): InnerBox => ({ label: value.label.replace('ESC', '<script>') });

export const encChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> => value;
export const decChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> =>
  value.map((item) => ({ childNote: item.childNote.replace('ESC', '<script>') }));

export const encRawChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> => value;
export const decRawChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> => value;

export const encRawBox = (value: InnerBox): InnerBox => value;
export const decRawBox = (value: InnerBox): InnerBox => value;

export const encRawList = (value: string[]): string[] => value;
export const decRawList = (value: string[]): string[] => value;
`,
    't1130.model.ts': `import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
import type { AdditionalProperties, PatternProperties, TSerde, TValidation } from '@exprtlabs/golem/tags';
import {
  assertPlainText,
  decBox,
  decChildList,
  decodeExpand,
  decRawBox,
  decRawChildList,
  decRawList,
  encBox,
  encChildList,
  encodeExpand,
  encRawBox,
  encRawChildList,
  encRawList,
  type InnerBox,
  type SafeHtml,
} from './guards.js';

export type TSubChild = IObject<{
  childNote: string;
}>;

export type TPureSafeHtmlOnly = IModel<{
  html: SafeHtml;
}>;
export class PureSafeHtmlOnly extends model<TPureSafeHtmlOnly>() {}

export type TNonScalarSerdeModel = IModel<{
  box: InnerBox & TSerde<typeof encBox, typeof decBox>;
  rawBox: InnerBox & TSerde<typeof encRawBox, typeof decRawBox, { skipStringGuard: true }>;
  rawList: string[] & TSerde<typeof encRawList, typeof decRawList, { skipStringGuard: true }>;
  child: TSubChild[] & TSerde<typeof encChildList, typeof decChildList>;
  rawChild: TSubChild[] & TSerde<typeof encRawChildList, typeof decRawChildList, { skipStringGuard: true }>;
  explicitSameFn: SafeHtml & TValidation<typeof assertPlainText>;
}>;
export class NonScalarSerdeModel extends model<TNonScalarSerdeModel>() {}

type Expanded = string & TSerde<typeof encodeExpand, typeof decodeExpand>;

export type TResidualConstraintModel = IModel<
  { id: string }
  & PatternProperties<{ '^p-': Expanded }>
  & AdditionalProperties<never>
>;
export class ResidualConstraintModel extends model<TResidualConstraintModel>() {}
`,
  });

  fs.writeFileSync(
    path.join(project.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard:\n    fn: ./src/guards.ts#assertPlainText\n    applyOn: both\n  issueMessages: {}\n',
  );
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  // Pure scalar SafeHtml must NOT emit an unnecessary #model-only validator.
  const validatorsSource = fs.readFileSync(
    path.join(project.root, '.golem/models/models.validators.generated.ts'),
    'utf8',
  );
  assert.doesNotMatch(validatorsSource, /TPureSafeHtmlOnly\w*_model_only/, 'pure scalar SafeHtml must not emit #model-only validator');

  // Same function used as both stringGuard and explicit TValidation emits .custom scan key.
  const scanSource = fs.readFileSync(
    path.join(project.root, '.golem/models/issue-messages.generated.ts'),
    'utf8',
  );
  assert.ok(scanSource.includes('"golem.string_guard"'), 'scan file includes golem.string_guard');
  assert.ok(scanSource.includes('"TNonScalarSerdeModel.explicitSameFn.custom"'), 'explicit TValidation with same fn emits .custom key');

  const mod = await import(pathToFileURL(path.join(project.root, 'build/t1130.model.js')).href) as {
    readonly NonScalarSerdeModel: {
      new (values: Record<string, unknown>): Record<string, unknown>;
      parse(text: string): Record<string, unknown>;
      toWireFormat(value: Record<string, unknown>): Record<string, unknown>;
    };
    readonly ResidualConstraintModel: {
      parse(text: string): Record<string, unknown>;
    };
  };

  const valid = {
    box: { label: 'clean' },
    rawBox: { label: '<b>allowed</b>' },
    rawList: ['<b>allowed</b>'],
    child: [{ childNote: 'clean' }],
    rawChild: [{ childNote: '<b>allowed</b>' }],
    explicitSameFn: 'clean',
  };
  const parsed = mod.NonScalarSerdeModel.parse(JSON.stringify(valid));
  assert.deepEqual(parsed.rawBox, { label: '<b>allowed</b>' });
  assert.deepEqual(parsed.rawList, ['<b>allowed</b>']);
  assert.deepEqual(parsed.rawChild, [{ childNote: '<b>allowed</b>' }]);

  // Egress in applyOn: 'both' still skips skipStringGuard: true non-scalar and referenced subtrees (#model-unguarded).
  const wire = mod.NonScalarSerdeModel.toWireFormat(new mod.NonScalarSerdeModel(valid));
  assert.deepEqual(wire.rawBox, { label: '<b>allowed</b>' });
  assert.deepEqual(wire.rawList, ['<b>allowed</b>']);
  assert.deepEqual(wire.rawChild, [{ childNote: '<b>allowed</b>' }]);

  // Post-decode string produced by non-scalar object or referenced TSerde is caught with code: 'string_guard'.
  assertStringGuardFailure(() => mod.NonScalarSerdeModel.parse(JSON.stringify({
    ...valid,
    box: { label: 'ESC' },
  })));
  assertStringGuardFailure(() => mod.NonScalarSerdeModel.parse(JSON.stringify({
    ...valid,
    child: [{ childNote: 'ESC' }],
  })));

  // Explicit TValidation using the SAME function as stringGuard reports code: 'custom', not 'string_guard'.
  assert.throws(
    () => mod.NonScalarSerdeModel.parse(JSON.stringify({ ...valid, explicitSameFn: '<b>bad</b>' })),
    (error: unknown) => {
      assert.ok(error instanceof LibError && error.kind === LibErrorKind.Validation);
      assert.equal(error.issues[0]?.code, 'custom');
      return true;
    },
  );

  // TSerde inside patternProperties constraint runs post-decode stringGuard via residualSchema.
  const parsedPattern = mod.ResidualConstraintModel.parse(JSON.stringify({ id: 'ok', 'p-a': 'safe' }));
  assert.equal(parsedPattern['p-a'], 'safe');
  assertStringGuardFailure(() => mod.ResidualConstraintModel.parse(JSON.stringify({ id: 'ok', 'p-a': 'ESC' })));

  // Under applyOn: 'ingress', a referenced IObject inside a TSerde container synthesizes #model-guarded and enforces post-decode stringGuard.
  const ingressProject = createModelProject(t, { prefix: 'golem-sg-t1130-ingress-' });
  writeModelSources(ingressProject.sourceRoot, {
    'guards.ts': `export function assertPlainText(value: string): boolean { return !value.includes('<'); }
export const encChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> => value;
export const decChildList = (value: Array<{ childNote: string }>): Array<{ childNote: string }> =>
  value.map((item) => ({ childNote: item.childNote.replace('ESC', '<script>') }));
`,
    'ingress.model.ts': `import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { decChildList, encChildList } from './guards.js';

export type TSubChild = IObject<{ childNote: string }>;
export type TGuardedRefModel = IModel<{
  child: TSubChild[] & TSerde<typeof encChildList, typeof decChildList>;
}>;
export class GuardedRefModel extends model<TGuardedRefModel>() {}
`,
  });
  fs.writeFileSync(
    path.join(ingressProject.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard: ./src/guards.ts#assertPlainText\n',
  );
  const ingressBuild = await buildModelProject(ingressProject.root);
  assert.equal(ingressBuild.code, 0, ingressBuild.stderr);

  const { GuardedRefModel } = await import(pathToFileURL(path.join(ingressProject.root, 'build/ingress.model.js')).href) as {
    readonly GuardedRefModel: { parse(text: string): Record<string, unknown> };
  };
  assert.deepEqual(GuardedRefModel.parse(JSON.stringify({ child: [{ childNote: 'clean' }] })).child, [{ childNote: 'clean' }]);
  assertStringGuardFailure(() => GuardedRefModel.parse(JSON.stringify({ child: [{ childNote: 'ESC' }] })));
});

test('scalar TSerde with same-value IfThenElse preserves skip-immediate on wire and guards post-decode model value', async (t) => {
  const project = createModelProject(t, { prefix: 'golem-sg-same-value-' });
  writeModelSources(project.sourceRoot, {
    'guards.ts': `import type { IfThenElse, MinLength, Pattern } from '@exprtlabs/golem/tags';
export function assertPlainText(value: string): boolean {
  return !value.includes('<');
}
export const encStripped = (value: string): string => value;
export const decStripped = (value: string & IfThenElse<string & Pattern<'^<'>, string & MinLength<1>>): string => {
  if (value === '<b>bad</b>') return '<bad>';
  return value.replace(/<[^>]*>/g, '');
};
`,
    'same-value.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { decStripped, encStripped } from './guards.js';

export type TConditionalSerde = IModel<{
  field: string & TSerde<typeof encStripped, typeof decStripped>;
}>;
export class ConditionalSerde extends model<TConditionalSerde>() {}
`,
  });
  fs.writeFileSync(
    path.join(project.root, 'golem.yaml'),
    'version: 1\nmodel:\n  stringGuard: ./src/guards.ts#assertPlainText\n',
  );
  const buildResult = await buildModelProject(project.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  const { ConditionalSerde } = await import(pathToFileURL(path.join(project.root, 'build/same-value.model.js')).href) as {
    readonly ConditionalSerde: { parse(text: string): { readonly field: string } };
  };
  assert.equal(ConditionalSerde.parse(JSON.stringify({ field: '<b>ok</b>' })).field, 'ok');
  assertStringGuardFailure(() => ConditionalSerde.parse(JSON.stringify({ field: '<b>bad</b>' })));
});

