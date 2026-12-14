import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  IssueRepresentation,
  IssueSource,
  LibError,
  LibErrorKind,
  issueOwnerOf,
  setIssueTranslator,
  snapshotIssues,
  toIssue,
  translateIssues,
  type Issue,
  type IssueDetail,
  type IssueTranslate,
} from '@exprtlabs/golem/errors';
import {
  ISSUE_MESSAGE_TEMPLATES,
  SHARED_ISSUE_PREFIX,
  fieldIssueKey,
  issueMessageSpec,
  schemaIssueMessage,
} from '@exprtlabs/golem/internal/generator-support';
import {
  deserializeDate,
  nestingDepthError,
  parseJson,
  rejectModelObject,
  unknownDiscriminatorValue,
  wireChecked,
} from '@exprtlabs/golem/internal/model-runtime';
import { deserializeTemporalInstant } from '@exprtlabs/golem/temporal';
import { ModelValidator } from '@exprtlabs/golem/validation';
import { generate } from '@exprtlabs/golem-model/generator';
import { plan as modelPlan } from '@exprtlabs/golem-model/plan';
import { Temporal as PolyfillTemporal } from 'temporal-polyfill';
import { buildModelProject, createModelProject, writeModelSources } from './model-project.js';

function extractScanKeys(source: string, fnName = 't'): Map<string, string> {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}\\((["'])([^"']+)\\1,\\s*(\\{[^\\n]+\\})\\);$`, 'gm');
  const found = new Map<string, string>();
  for (const match of source.matchAll(pattern)) {
    found.set(match[2], match[3]);
  }
  return found;
}

test('default English output matches every SchemaIssueDetail and runtime error variant', () => {
  const cases: readonly [IssueDetail, string, string][] = [
    [{ code: 'type', expected: ['string'] }, 'golem.type', 'Expected string'],
    [{ code: 'type', expected: ['string', 'number'] }, 'golem.type', 'Expected string or number'],
    [
      { code: 'type', expected: ['integer'] },
      'golem.type.integer',
      'Expected integer: an integer must lie within ±9007199254740991, because JSON numbers in JavaScript cannot carry a larger integer exactly',
    ],
    [{ code: 'instance', model: 'Date' }, 'golem.instance', 'Expected an instance of Date'],
    [{ code: 'required', key: 'email' }, 'golem.required', 'Missing required property "email"'],
    [{ code: 'unknownKey', key: 'extra' }, 'golem.unknownKey', 'Unknown property "extra"'],
    [{ code: 'invalidKey', key: 'bad$' }, 'golem.invalidKey', 'Invalid property name "bad$"'],
    [{ code: 'literal', expected: ['a', 'b'] }, 'golem.literal', 'Must be "a" or "b"'],
    [{ code: 'union', matched: 0 }, 'golem.union.none', 'Does not match any of the allowed alternatives'],
    [{ code: 'union', matched: 2 }, 'golem.union.multiple', 'Matches more than one alternative; it must match exactly one'],
    [{ code: 'tooSmall', measure: 'value', limit: 10, inclusive: true }, 'golem.tooSmall.value.inclusive', 'Must be at least 10'],
    [{ code: 'tooSmall', measure: 'value', limit: 10, inclusive: false }, 'golem.tooSmall.value.exclusive', 'Must be greater than 10'],
    [{ code: 'tooBig', measure: 'value', limit: 10, inclusive: true }, 'golem.tooBig.value.inclusive', 'Must be at most 10'],
    [{ code: 'tooBig', measure: 'value', limit: 10, inclusive: false }, 'golem.tooBig.value.exclusive', 'Must be less than 10'],
    [{ code: 'tooSmall', measure: 'length', limit: 1, inclusive: true }, 'golem.tooSmall.length.inclusive', 'Must be at least 1 character'],
    [{ code: 'tooSmall', measure: 'length', limit: 3, inclusive: true }, 'golem.tooSmall.length.inclusive', 'Must be at least 3 characters'],
    [{ code: 'tooSmall', measure: 'length', limit: 2, inclusive: false }, 'golem.tooSmall.length.exclusive', 'Must be more than 2 characters'],
    [{ code: 'tooBig', measure: 'length', limit: 1, inclusive: true }, 'golem.tooBig.length.inclusive', 'Must be at most 1 character'],
    [{ code: 'tooBig', measure: 'length', limit: 5, inclusive: false }, 'golem.tooBig.length.exclusive', 'Must be fewer than 5 characters'],
    [{ code: 'tooSmall', measure: 'items', limit: 1, inclusive: true }, 'golem.tooSmall.items.inclusive', 'Must have at least 1 item'],
    [{ code: 'tooSmall', measure: 'items', limit: 2, inclusive: false }, 'golem.tooSmall.items.exclusive', 'Must have more than 2 items'],
    [{ code: 'tooBig', measure: 'items', limit: 4, inclusive: true }, 'golem.tooBig.items.inclusive', 'Must have at most 4 items'],
    [{ code: 'tooBig', measure: 'items', limit: 1, inclusive: false }, 'golem.tooBig.items.exclusive', 'Must have fewer than 1 item'],
    [{ code: 'tooSmall', measure: 'properties', limit: 1, inclusive: true }, 'golem.tooSmall.properties.inclusive', 'Must have at least 1 property'],
    [{ code: 'tooSmall', measure: 'properties', limit: 2, inclusive: false }, 'golem.tooSmall.properties.exclusive', 'Must have more than 2 properties'],
    [{ code: 'tooBig', measure: 'properties', limit: 3, inclusive: true }, 'golem.tooBig.properties.inclusive', 'Must have at most 3 properties'],
    [{ code: 'tooBig', measure: 'properties', limit: 2, inclusive: false }, 'golem.tooBig.properties.exclusive', 'Must have fewer than 2 properties'],
    [{ code: 'tooSmall', measure: 'matches', limit: 1, inclusive: true }, 'golem.tooSmall.matches.inclusive', 'Must have at least 1 matching item'],
    [{ code: 'tooSmall', measure: 'matches', limit: 2, inclusive: false }, 'golem.tooSmall.matches.exclusive', 'Must have more than 2 matching items'],
    [{ code: 'tooBig', measure: 'matches', limit: 3, inclusive: true }, 'golem.tooBig.matches.inclusive', 'Must have at most 3 matching items'],
    [{ code: 'tooBig', measure: 'matches', limit: 2, inclusive: false }, 'golem.tooBig.matches.exclusive', 'Must have fewer than 2 matching items'],
    [{ code: 'pattern', pattern: '^[a-z]+$' }, 'golem.pattern', 'Must match the pattern ^[a-z]+$'],
    [{ code: 'format', format: 'email' }, 'golem.format', 'Must be a valid email'],
    [
      { code: 'format', format: 'int64' },
      'golem.format.int64',
      'Must be a valid int64 within ±9007199254740991, because JSON numbers in JavaScript cannot carry a larger integer exactly',
    ],
    [{ code: 'multipleOf', divisor: 5 }, 'golem.multipleOf', 'Must be a multiple of 5'],
    [{ code: 'unique', indexes: [0, 3] }, 'golem.unique', 'Items at index 0 and 3 are equal; items must be unique'],
    [{ code: 'not' }, 'golem.not', 'Must not match the excluded shape'],
    [{ code: 'never' }, 'golem.never', 'No value is allowed here'],
    [{ code: 'custom' }, 'golem.custom', 'Invalid value'],
    [{ code: 'custom', reason: 'Must not be blank' }, 'golem.custom', 'Must not be blank'],
    [{ code: 'string_guard' }, 'golem.string_guard', 'Must not contain HTML markup or unsafe text'],
    [{ code: 'string_guard', reason: 'HTML not allowed' }, 'golem.string_guard', 'HTML not allowed'],
    [{ code: 'invalid_json' }, 'golem.invalid_json', 'The input is not valid JSON.'],
    [{ code: 'serialization' }, 'golem.serialization', 'Serialization failed.'],
    [{ code: 'deserialization' }, 'golem.deserialization', 'Deserialization failed.'],
    [
      { code: 'deserialization', reasonKind: 'unknownDiscriminator', property: 'kind', value: '"fish"' },
      'golem.deserialization.unknownDiscriminator',
      'Unknown kind discriminator value: "fish".',
    ],
    [
      { code: 'deserialization', reasonKind: 'maxDepth', maxDepth: 12 },
      'golem.deserialization.maxDepth',
      'The input nests objects and arrays deeper than 12 levels. Raise the maxDepth option to accept deeper input.',
    ],
    [
      { code: 'deserialization', reasonKind: 'expectedObject', expected: 'Order' },
      'golem.deserialization.expectedObject',
      'Order expected an object.',
    ],
  ];

  assert.equal(SHARED_ISSUE_PREFIX, 'golem');
  assert.equal(fieldIssueKey('Order.title', 'tooSmall'), 'Order.title.tooSmall');

  for (const [detail, expectedKey, expectedText] of cases) {
    const spec = issueMessageSpec(detail);
    assert.equal(spec.key, expectedKey);
    assert.equal(spec.defaultValue, expectedText);
    assert.ok(expectedKey in ISSUE_MESSAGE_TEMPLATES, `missing template for ${expectedKey}`);
    if (
      detail.code !== 'invalid_json'
      && detail.code !== 'serialization'
      && detail.code !== 'deserialization'
      && detail.code !== 'external'
    ) {
      assert.equal(schemaIssueMessage(detail), expectedText);
    }
  }
});

test('two-level fallback: field key wins -> empty/echo falls to shared key -> empty/echo falls to English; non-string throws TypeError', () => {
  const issue = toIssue(
    { path: ['title'], owner: 'TaskInput.title', code: 'tooSmall', measure: 'length', limit: 3, inclusive: true },
    IssueSource.TypeScript,
    IssueRepresentation.Model,
  );
  // Owner is stored on an internal symbol slot, never on public JSON keys.
  assert.equal(Object.hasOwn(issue, 'owner'), false);
  assert.equal(issueOwnerOf(issue), 'TaskInput.title');

  // 1. Field key wins.
  const [fieldTranslated] = translateIssues([issue], (key, opts) => {
    if (key === 'TaskInput.title.tooSmall') return `Title needs ${String(opts.count)} chars`;
    return opts.defaultValue;
  });
  assert.equal(fieldTranslated.message, 'Title needs 3 chars');
  assert.equal(issueOwnerOf(fieldTranslated), 'TaskInput.title');

  // 2. Empty string or key-echo on field key falls back to shared key.
  for (const fieldReply of ['', 'TaskInput.title.tooSmall']) {
    const [sharedTranslated] = translateIssues([issue], (key, opts) => {
      if (key === 'TaskInput.title.tooSmall') return fieldReply;
      if (key === 'golem.tooSmall.length.inclusive') return `Min ${String(opts.count)} chars (shared)`;
      return opts.defaultValue;
    });
    assert.equal(sharedTranslated.message, 'Min 3 chars (shared)');
  }

  // 3. Empty string or key-echo on both field and shared keys falls back to English default.
  const [englishFallback] = translateIssues([issue], (key) => key);
  assert.equal(englishFallback.message, 'Must be at least 3 characters');

  const [emptyFallback] = translateIssues([issue], () => '');
  assert.equal(emptyFallback.message, 'Must be at least 3 characters');

  // 4. Non-string return throws TypeError.
  assert.throws(
    () => translateIssues([issue], (() => 42) as unknown as IssueTranslate),
    TypeError,
  );
  assert.throws(
    () => setIssueTranslator('not-a-function' as unknown as IssueTranslate),
    TypeError,
  );
});

test('setIssueTranslator formats runtime errors (invalid_json, unknownDiscriminator, maxDepth, expectedObject) and snapshotIssues preserves metadata', () => {
  const dict: Record<string, string> = {
    'golem.invalid_json': 'JSON invalide.',
    'golem.deserialization.unknownDiscriminator': 'Tag inconnu',
    'golem.deserialization.maxDepth': 'Profondeur max depassee',
    'golem.deserialization.expectedObject': 'Objet attendu',
  };
  setIssueTranslator((key, opts) => dict[key] ?? opts.defaultValue);
  try {
    assert.throws(
      () => parseJson('{bad'),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.kind, LibErrorKind.InvalidJson);
        assert.equal(error.issues[0].message, 'JSON invalide.');
        return true;
      },
    );

    assert.throws(
      () => unknownDiscriminatorValue('kind', 'bird', 'deserialize'),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.kind, LibErrorKind.Deserialization);
        assert.equal(error.issues[0].message, 'Tag inconnu');
        return true;
      },
    );

    const depthError = nestingDepthError(8);
    assert.equal(depthError.issues[0].message, 'Profondeur max depassee');

    assert.throws(
      () => rejectModelObject('Order'),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.issues[0].message, 'Objet attendu');
        return true;
      },
    );

    // Per-request translateIssues can re-translate frozen snapshots from LibError.
    const snapped = snapshotIssues(depthError.issues);
    const [retranslated] = translateIssues(snapped, (key, opts) =>
      key === 'golem.deserialization.maxDepth' ? `Max depth ${String(opts.maxDepth)}` : opts.defaultValue,
    );
    assert.equal(retranslated.message, 'Max depth 8');
  } finally {
    setIssueTranslator(undefined);
  }
});

test('final precedence: messages() override, TValidation reason, extend() reason, and setErrors() stay unchanged under translateIssues', () => {
  const validator = new ModelValidator<{ name: string }>({ name: '' }, { cache: 'attach' });
  validator.messages({ 'name.tooSmall': 'Custom override message' });

  const schemaIssue = toIssue(
    { path: ['name'], owner: 'User.name', code: 'tooSmall', measure: 'length', limit: 3, inclusive: true },
    IssueSource.TypeScript,
    IssueRepresentation.Model,
  );
  const overridden = validator.formatIssue(schemaIssue, false);
  const customWithReason = toIssue(
    { path: ['name'], owner: 'User.name', code: 'custom', reason: 'Must not be blank' },
    IssueSource.Custom,
    IssueRepresentation.Model,
  );
  const customWithoutReason = toIssue(
    { path: ['name'], owner: 'User.name', code: 'custom' },
    IssueSource.Custom,
    IssueRepresentation.Model,
  );
  const stringGuardWithReason = toIssue(
    { path: ['name'], owner: 'User.name', code: 'string_guard', reason: 'HTML not allowed' },
    IssueSource.Custom,
    IssueRepresentation.Model,
  );
  const stringGuardWithoutReason = toIssue(
    { path: ['name'], owner: 'User.name', code: 'string_guard' },
    IssueSource.Custom,
    IssueRepresentation.Model,
  );
  validator.setErrors({ name: 'Already taken on server' });
  const externalIssue = validator.issues[0];

  const translated = translateIssues(
    snapshotIssues([overridden, customWithReason, customWithoutReason, stringGuardWithReason, stringGuardWithoutReason, externalIssue]),
    (key) => (key === 'golem.string_guard' ? 'TRANSLATED:golem.string_guard' : key === 'User.name.string_guard' ? '' : `TRANSLATED:${key}`),
  );
  assert.equal(translated[0].message, 'Custom override message');
  assert.equal(translated[1].message, 'Must not be blank');
  assert.equal(translated[2].message, 'TRANSLATED:User.name.custom');
  assert.equal(translated[3].message, 'HTML not allowed');
  assert.equal(translated[4].message, 'TRANSLATED:golem.string_guard');
  assert.equal(translated[5].message, 'Already taken on server');
});

test('opt-in byte-identical validators when model.issueMessages is absent, and end-to-end owner stamping + scan file emission when enabled', async (t) => {
  const projectA = createModelProject(t, { prefix: 'golem-i18n-off-' });
  const projectB = createModelProject(t, { prefix: 'golem-i18n-on-' });
  const modelFiles = {
    'rules.ts': `export function notBlank(value: string): boolean | string {
      return value.trim().length > 0 ? true : 'Title must not be blank';
    }
    export function noSpaces(value: string): boolean {
      return !value.includes(' ');
    }`,
    'address.model.ts': `import { model, type IModel } from '@exprtlabs/golem/model';
    import type { MinLength } from '@exprtlabs/golem/tags';
    export type TAddress = IModel<{
      city: string & MinLength<2>;
    }>;
    export class Address extends model<TAddress>() {}`,
    'order.model.ts': `import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
    import type { MaxItems, MinItems, MinLength, Minimum, PatternProperties, TValidation } from '@exprtlabs/golem/tags';
    import { notBlank, noSpaces } from './rules.js';
    import { Address } from './address.model.js';

    export type TOrder = IModel<{
      title: string & MinLength<3> & TValidation<typeof notBlank>;
      code: string & TValidation<typeof noSpaces>;
      amount: number & Minimum<1>;
      tags: (string & MinLength<2>)[] & MinItems<1> & MaxItems<3>;
      shipping: Address;
      meta?: { note: string };
    }>;
    export class Order extends model<TOrder>() {}

    // Uses patternProperties to exercise the JSON Schema fallback path (lower.ts).
    export type TFallbackOrder = IObject<{
      label: string & MinLength<2>;
    } & PatternProperties<{ '^x-': string }>>;`,
  };
  writeModelSources(projectA.sourceRoot, modelFiles);
  writeModelSources(projectB.sourceRoot, modelFiles);

  // 1. Without model.issueMessages: zero `owner:` in generated validators and no scan file.
  const withoutRes = generate({
    root: projectA.root,
    profile: { validation: true },
  });
  const validatorWithout = withoutRes.artifacts.find(a => a.path.endsWith('models.validators.generated.ts'));
  assert.ok(validatorWithout, 'validators module generated without issueMessages');
  assert.equal(validatorWithout.content.includes('owner:'), false);
  assert.equal(withoutRes.artifacts.some(a => a.path.endsWith('issue-messages.generated.ts')), false);

  // 2. With model.issueMessages enabled (default output + custom function):
  fs.writeFileSync(
    path.join(projectB.root, 'golem.yaml'),
    'version: 1\nmodel:\n  issueMessages: {}\n',
  );
  const buildResult = await buildModelProject(projectB.root);
  assert.equal(buildResult.code, 0, buildResult.stderr);

  const defaultScanPath = path.join(projectB.root, '.golem/models/issue-messages.generated.ts');
  assert.ok(fs.existsSync(defaultScanPath), 'default scan file written to .golem/models/issue-messages.generated.ts');
  const scanSource = fs.readFileSync(defaultScanPath, 'utf8');
  assert.match(scanSource, /export \{\};/);
  assert.match(scanSource, /declare const t: \(key: string, options\?: object\) => string;/);
  const scanKeys = extractScanKeys(scanSource, 't');

  // Plural shared key metadata present.
  assert.match(scanKeys.get('golem.tooSmall.length.inclusive') ?? '', /count: 0, defaultValue_one: "Must be at least \{\{count\}\} character"/);
  assert.ok(scanKeys.has('golem.invalid_json'));
  assert.ok(scanKeys.has('golem.deserialization.maxDepth'));

  // Direct TS-to-IR field keys and fallback (lower.ts) field keys both present in scan file.
  assert.ok(scanKeys.has('TOrder.title.required'));
  assert.ok(scanKeys.has('TOrder.title.tooSmall'));
  assert.ok(scanKeys.has('TOrder.title.custom'));
  assert.ok(scanKeys.has('TOrder.code.custom'));
  assert.ok(scanKeys.has('TOrder.amount.tooSmall'));
  assert.ok(scanKeys.has('TOrder.tags.tooSmall'));
  assert.ok(scanKeys.has('TAddress.city.tooSmall'));
  assert.ok(scanKeys.has('TFallbackOrder.label.tooSmall'));

  // Execute built Order class and prove failing inputs produce exact field keys present in the scan file (both failFast and failAll).
  const orderModule = await import(pathToFileURL(path.join(projectB.root, 'build/order.model.js')).href) as {
    readonly Order: {
      parse(text: string, options?: { readonly failFast?: boolean }): unknown;
      validate(value: unknown): boolean;
    };
  };

  // Fail-all on Order: title tooSmall, code custom (no reason), amount tooSmall, tags[0] tooSmall, shipping.city tooSmall, meta.note (anonymous inline object -> no owner).
  let caughtAll: LibError | undefined;
  try {
    orderModule.Order.parse(JSON.stringify({
      title: 'ab',
      code: 'has space',
      amount: 0,
      tags: ['x'],
      shipping: { city: 'a' },
      meta: {},
    }), { failFast: false });
  } catch (error) {
    assert.ok(error instanceof LibError);
    caughtAll = error;
  }
  assert.ok(caughtAll, 'expected Order.parse to throw LibError');

  const seenFieldKeys = new Set<string>();
  const translatedAll = translateIssues(caughtAll.issues, (key, opts) => {
    if (!key.startsWith('golem.')) seenFieldKeys.add(key);
    return key === 'TOrder.amount.tooSmall' ? 'Amount must be positive' : opts.defaultValue;
  });

  // Every runtime field key emitted must exist in the generated scan file!
  for (const key of seenFieldKeys) {
    assert.ok(scanKeys.has(key), `runtime field key ${key} missing from scan file`);
  }
  assert.ok(seenFieldKeys.has('TOrder.title.tooSmall'));
  assert.ok(seenFieldKeys.has('TOrder.amount.tooSmall'));
  assert.ok(seenFieldKeys.has('TOrder.tags.tooSmall'));
  assert.ok(seenFieldKeys.has('TAddress.city.tooSmall'));

  // Model-only TValidation returning boolean false (no reason) runs after valid wire decode and stamps TOrder.code.custom.
  let caughtCodeCustom: LibError | undefined;
  try {
    orderModule.Order.parse(JSON.stringify({
      title: 'valid',
      code: 'has space',
      amount: 5,
      tags: ['ok'],
      shipping: { city: 'NYC' },
    }), { failFast: false });
  } catch (error) {
    assert.ok(error instanceof LibError);
    caughtCodeCustom = error;
  }
  assert.ok(caughtCodeCustom, 'expected Order.parse to reject code with spaces');
  translateIssues(caughtCodeCustom.issues, (key, opts) => {
    if (!key.startsWith('golem.')) seenFieldKeys.add(key);
    return opts.defaultValue;
  });
  assert.ok(seenFieldKeys.has('TOrder.code.custom'));
  assert.ok(scanKeys.has('TOrder.code.custom'));

  // Anonymous inline object `meta.note` has NO owner.
  const metaNoteIssue = caughtAll.issues.find(i => i.path.join('.') === 'meta.note');
  assert.ok(metaNoteIssue, 'expected meta.note required issue');
  assert.equal(issueOwnerOf(metaNoteIssue), undefined);

  // Field translation applied to amount.
  const amountIssue = translatedAll.find(i => i.path.join('.') === 'amount');
  assert.equal(amountIssue?.message, 'Amount must be positive');

  // Fail-fast mode also stamps owner cleanly.
  let caughtFast: LibError | undefined;
  try {
    orderModule.Order.parse(JSON.stringify({
      title: '   ',
      code: 'ok',
      amount: 5,
      tags: ['ok'],
      shipping: { city: 'NYC' },
    }), { failFast: true });
  } catch (error) {
    assert.ok(error instanceof LibError);
    caughtFast = error;
  }
  assert.ok(caughtFast);
  assert.equal(caughtFast.issues.length, 1);
  assert.equal(caughtFast.issues[0].code, 'custom');
  // TValidation string reason is marked final so translateIssues keeps it.
  const [finalReason] = translateIssues(caughtFast.issues, () => 'OVERWRITTEN');
  assert.equal(finalReason.message, 'Title must not be blank');
});

test('custom output, dotted function name, packages partitioning (zero duplicate keys), and RUNM1093 duplicate declaration error', (t) => {
  const project = createModelProject(t, { prefix: 'golem-i18n-pkgs-' });
  writeModelSources(project.sourceRoot, {
    'billing/invoice.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
    import type { MinLength, Minimum } from '@exprtlabs/golem/tags';
    export type TInvoice = IObject<{
      number: string & MinLength<4>;
      total: number & Minimum<0>;
    }>;`,
    'app.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
    import type { MinLength, Pattern } from '@exprtlabs/golem/tags';
    export type TAppConfig = IObject<{
      slug: string & MinLength<2> & Pattern<'^[a-z-]+$'>;
    }>;`,
  });

  const customOutput = path.join(project.sourceRoot, 'i18n/issue-messages.generated.ts');
  const billingPkg = path.join(project.sourceRoot, 'billing');
  const result = generate({
    root: project.root,
    profile: { validation: true },
    issueMessages: {
      function: 'i18n.t',
      output: customOutput,
      packages: [billingPkg],
    },
  });

  const billingScan = result.artifacts.find(a => a.path === path.join(billingPkg, 'issue-messages.generated.ts'));
  const rootScan = result.artifacts.find(a => a.path === customOutput);
  assert.ok(billingScan, 'billing package scan file emitted');
  assert.ok(rootScan, 'custom root scan file emitted');

  assert.match(billingScan.content, /declare const i18n: \{ readonly t: \(key: string, options\?: object\) => string \};/);
  assert.match(rootScan.content, /declare const i18n: \{ readonly t: \(key: string, options\?: object\) => string \};/);

  const billingKeys = extractScanKeys(billingScan.content, 'i18n.t');
  const rootKeys = extractScanKeys(rootScan.content, 'i18n.t');

  assert.ok(billingKeys.has('TInvoice.number.tooSmall'));
  assert.ok(billingKeys.has('TInvoice.total.tooSmall'));
  assert.ok(rootKeys.has('TAppConfig.slug.pattern'));
  assert.ok(rootKeys.has('golem.invalid_json'));

  // Zero duplicate keys across package scan files and root scan file.
  for (const key of billingKeys.keys()) {
    assert.equal(rootKeys.has(key), false, `duplicate key "${key}" emitted in both billing and root scan files`);
  }

  // Duplicate declaration names across files throw RUNM1093 when issueMessages is enabled.
  const dupProject = createModelProject(t, { prefix: 'golem-i18n-dup-' });
  writeModelSources(dupProject.sourceRoot, {
    'a.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
    export type TShared = IObject<{ a: string }>;`,
    'b.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
    export type TShared = IObject<{ b: number }>;`,
  });
  assert.throws(
    () => generate({
      root: dupProject.root,
      profile: { validation: true },
      issueMessages: {
        function: 't',
        output: path.join(dupProject.root, '.golem/models/issue-messages.generated.ts'),
        packages: [],
      },
    }),
    /RUNM1093/,
  );
});

test('custom translator translates deserializeDate, deserializeTemporalInstant, and wireChecked failures', () => {
  const dict: Record<string, string> = {
    'golem.deserialization.invalidDate': 'Date invalide.',
    'golem.deserialization.invalidTemporal': 'Temporal invalide',
    'golem.deserialization.expectedType': 'Type attendu invalide',
  };
  const prevTemporal = (globalThis as { Temporal?: unknown }).Temporal;
  (globalThis as { Temporal?: unknown }).Temporal = PolyfillTemporal;
  setIssueTranslator((key, opts) => {
    if (key === 'golem.deserialization.invalidTemporal') return `Temporal ${String(opts.expected)} invalide`;
    if (key === 'golem.deserialization.expectedType') return `Attendu: ${String(opts.expected)}`;
    return dict[key] ?? opts.defaultValue;
  });
  try {
    assert.throws(
      () => deserializeDate('not-a-date'),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.kind, LibErrorKind.Deserialization);
        assert.equal(error.issues[0].message, 'Date invalide.');
        return true;
      },
    );

    assert.throws(
      () => deserializeTemporalInstant('bad-instant' as never),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.kind, LibErrorKind.Deserialization);
        assert.equal(error.issues[0].message, 'Temporal Instant invalide');
        return true;
      },
    );

    const checkedNumber = wireChecked('number', (v) => v);
    assert.throws(
      () => checkedNumber('not-a-number'),
      (error: unknown) => {
        assert.ok(error instanceof LibError);
        assert.equal(error.kind, LibErrorKind.Deserialization);
        assert.equal(error.issues[0].message, 'Attendu: number');
        return true;
      },
    );
  } finally {
    setIssueTranslator(undefined);
    if (prevTemporal === undefined) delete (globalThis as { Temporal?: unknown }).Temporal;
    else (globalThis as { Temporal?: unknown }).Temporal = prevTemporal;
  }
});

test('scan file includes minProperties/maxProperties and discriminated union field keys, and output/packages collision throws', (t) => {
  const project = createModelProject(t, { prefix: 'golem-i18n-fields-' });
  writeModelSources(project.sourceRoot, {
    'shapes.model.ts': `import type { IObject } from '@exprtlabs/golem/model';
    import type { Discriminator, MaxProperties, MinProperties } from '@exprtlabs/golem/tags';
    type EventA = { kind: 'a'; value: number };
    type EventB = { kind: 'b'; label: string };
    export type TShapes = IObject<{
      attrs: Record<string, string> & MinProperties<1> & MaxProperties<3>;
      event: (EventA | EventB) & Discriminator<'kind'>;
    }>;`,
  });

  const scanOutput = path.join(project.root, '.golem/models/issue-messages.generated.ts');
  const result = generate({
    root: project.root,
    profile: { validation: true },
    issueMessages: {
      function: 't',
      output: scanOutput,
      packages: [],
    },
  });
  const scan = result.artifacts.find(a => a.path === scanOutput);
  assert.ok(scan, 'scan file emitted');
  const keys = extractScanKeys(scan.content, 't');
  assert.ok(keys.has('TShapes.attrs.tooSmall'), 'expected TShapes.attrs.tooSmall for MinProperties');
  assert.ok(keys.has('TShapes.attrs.tooBig'), 'expected TShapes.attrs.tooBig for MaxProperties');
  assert.ok(keys.has('TShapes.event.literal'), 'expected TShapes.event.literal for discriminated union');
  assert.ok(keys.has('golem.deserialization.invalidDate'));
  assert.ok(keys.has('golem.deserialization.invalidTemporal'));
  assert.ok(keys.has('golem.deserialization.expectedType'));

  // model.issueMessages.output colliding with <pkg>/issue-messages.generated.ts throws.
  assert.throws(
    () => modelPlan.declare({
      configFile: path.join(project.root, 'golem.yaml'),
      directory: project.root,
      tsconfig: path.join(project.root, 'tsconfig.json'),
      profile: { validation: true, allowAny: false, unknownFormats: 'error' },
      block: {
        issueMessages: {
          output: 'src/billing/issue-messages.generated.ts',
          packages: ['src/billing'],
        },
      },
    }),
    /collides with package scan output/,
  );
});
