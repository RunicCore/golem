// The rewrite participant of the runic extension (the extension entry `./runic-extension`).
// Emits WeakMap bottom-of-class registrations (`registerRunicRouteCodec`) for `@runic/core` controllers without Reflect metadata or NestJS/RxJS dependencies.
import type { CodecDataParticipant } from '@exprtlabs/golem-model/plan';
import type * as ts from '@exprtlabs/golem/internal/ts';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import type { GolemDiagnostic, GolemExtension, RewriteParticipantInput, RewriteParticipantResult } from '@exprtlabs/golem/generator-api';
import { assertNever } from '@exprtlabs/golem/internal/generator-support';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import { literalPropertyName } from '@exprtlabs/golem/internal/static-value';
import { decoratorIdentity, resolvedSymbolAt, staticDecoratorKey } from '@exprtlabs/golem/internal/type-analysis';
import {
  analyzeHeadersParameter,
  CODE_ANONYMOUS_CONTROLLER,
  CODE_NOT_A_MODEL,
  diagnoseNonModelInput,
  handlerInputFaults,
  handlerInputModel,
  inputConversion,
  insertion,
  modelTypeNode,
  parameterDecoratorOf,
  resolveModelBinding,
  wholeHeadersDecoratorOf,
  type HandlerInput,
  type ModelBinding,
  type RewriteScope,
} from '../nest/binding-analysis.js';
import { RUNIC_CATALOG } from '../nest/packages.js';
import { nodeQueryFields } from '../nest/query-fields.js';
import type { RunicInputSpec, RunicReturnSpec, RunicRouteCodecSpec } from '../runtime/runic-binding.js';

const RUNIC_RUNTIME_MODULE = '@exprtlabs/golem-ts-openapi/internal/runic-runtime';
const REGISTER_ROUTE_CODEC = 'registerRunicRouteCodec';
const RUNIC_PARAMETER_DECORATORS: readonly string[] = ['Body', 'Query'];
const INTERCEPTOR_NAME = 'CoreValidationInterceptor';

function hasRunicDecorator({ ts, checker }: RewriteScope, node: ts.Node, predicate: (name: string) => boolean): boolean {
  return (ts.getDecorators(node) ?? []).some((decorator) => {
    const { name, packageName } = decoratorIdentity(checker, decorator, RUNIC_CATALOG.httpPackages);
    return packageName !== undefined && RUNIC_CATALOG.httpPackages.includes(packageName) && name !== undefined && predicate(name);
  });
}

function replaceOrPushSlot(list: RunicInputSpec[], spec: RunicInputSpec): void {
  const existingIndex = list.findIndex((item) => item.paramIndex === spec.paramIndex);
  if (existingIndex >= 0) list[existingIndex] = spec;
  else list.push(spec);
}

/** Whether `container` already registers `registerRunicRouteCodec(className, ...)` (plain or rewritten), ensuring idempotency on double scans. */
function hasExistingRunicRegistration({ ts, checker }: RewriteScope, container: ts.Node, className: string): boolean {
  const statements = ts.isSourceFile(container)
    ? container.statements
    : ts.isBlock(container) || ts.isModuleBlock(container)
      ? container.statements
      : undefined;
  if (statements === undefined) return false;

  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (call.arguments.length < 1) continue;
    const firstArg = call.arguments[0];
    if (!ts.isIdentifier(firstArg) || firstArg.text !== className) continue;
    let callee: ts.Expression = call.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isIdentifier(callee) && (callee.text === `${REWRITE_IMPORT_PREFIX}${REGISTER_ROUTE_CODEC}` || callee.text === REGISTER_ROUTE_CODEC)) {
      return true;
    }
    const sym = resolvedSymbolAt(checker, callee);
    if (sym?.getName() === REGISTER_ROUTE_CODEC) return true;
  }
  return false;
}

function rewriteRunicFile(input: RewriteParticipantInput): RewriteParticipantResult {
  const { ts, checker, file, root, core } = input;
  const scope: RewriteScope = { ts, checker, core, root, file };
  const warn = input.options.nonModelInputs === 'warn';
  const edits: RewriteEdit[] = [];
  const diagnostics: GolemDiagnostic[] = [];
  const nonModelSeverity = warn ? GolemDiagnosticSeverity.Warning : GolemDiagnosticSeverity.Error;
  const nonModelAdvice = warn
    ? 'Generation continues, because golem.yaml sets nonModelInputs: warn.'
    : 'An app with its own interceptor can set nonModelInputs: warn on the runic extension in golem.yaml.';
  const bindParameter = (typeNode: ts.TypeNode, decorator: string): ModelBinding =>
    resolveModelBinding(scope, typeNode, { kind: 'input', text: decorator === 'Query' }, INTERCEPTOR_NAME);

  const visitClass = (cls: ts.ClassDeclaration): void => {
    const isController = hasRunicDecorator(scope, cls, (name) => name === 'Controller');
    if (cls.name !== undefined && hasExistingRunicRegistration(scope, cls.parent, cls.name.text)) return;
    const pending: { readonly methodName: string; readonly spec: RunicRouteCodecSpec }[] = [];

    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member) || !member.body) continue;
      if (member.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword)) continue;
      const methodName = literalPropertyName(member.name);
      if (methodName === undefined) continue;

      const bodySpecs: RunicInputSpec[] = [];
      const querySpecs: RunicInputSpec[] = [];
      const headerSpecs: RunicInputSpec[] = [];
      let returnsSpec: RunicReturnSpec | undefined;
      const inputs: HandlerInput[] = [];

      const putSlot = (decorator: string, spec: RunicInputSpec): void => {
        if (decorator === 'Body') replaceOrPushSlot(bodySpecs, spec);
        else if (decorator === 'Query') replaceOrPushSlot(querySpecs, spec);
      };

      member.parameters.forEach((parameter, paramIndex) => {
        const { type } = parameter;
        const headersDecorator = type === undefined ? undefined : wholeHeadersDecoratorOf(scope, parameter, RUNIC_CATALOG.httpPackages);
        if (type !== undefined && headersDecorator !== undefined) {
          const result = analyzeHeadersParameter(scope, type, INTERCEPTOR_NAME);
          switch (result.kind) {
            case 'skip': return;
            case 'diagnostic':
              diagnostics.push(...result.diagnostics);
              return;
            case 'bound':
              diagnostics.push(...result.diagnostics);
              headerSpecs.push({ kind: 'codec', paramIndex, id: result.id, array: false });
              if (cls.name !== undefined) core.loadCodecModule(result.id, result.name);
              return;
            default:
              assertNever(result);
          }
        }

        const found = parameterDecoratorOf(scope, parameter, RUNIC_CATALOG.httpPackages, RUNIC_PARAMETER_DECORATORS);
        if (!type || found === undefined) return;
        const { node: decoratorNode, name: decorator } = found;
        const binding = bindParameter(type, decorator);
        const { id, array, name, union } = binding;
        const field = staticDecoratorKey(checker, decoratorNode);
        const fieldProp = field === undefined ? {} : { field };
        const conversion = inputConversion(binding, field);
        if (conversion !== 'converted') {
          const { diagnostic, faultReason } = diagnoseNonModelInput(
            scope, type, decorator, binding, conversion, INTERCEPTOR_NAME, nonModelAdvice, nonModelSeverity,
          );
          diagnostics.push(diagnostic);
          if (warn && faultReason !== undefined) {
            putSlot(decorator, { kind: 'fault', paramIndex, ...fieldProp, reason: faultReason });
          }
          return;
        }

        inputs.push({ parameter, paramIndex, decorator, node: decoratorNode, field, array, model: handlerInputModel(binding) });
        if (union) {
          putSlot(decorator, {
            kind: 'union',
            paramIndex,
            ...fieldProp,
            property: union.property,
            variants: union.variants.map((variant) => [variant.values, variant.id]),
          });
          if (cls.name !== undefined) {
            for (const variant of union.variants) core.loadCodecModule(variant.id, variant.name);
          }
        } else {
          putSlot(decorator, { kind: 'codec', paramIndex, ...fieldProp, id, array });
          if (cls.name !== undefined) core.loadCodecModule(id, name);
        }
      });

      for (const { parameter, paramIndex, decorator, field, message } of handlerInputFaults(file, inputs, INTERCEPTOR_NAME, 'Runic')) {
        diagnostics.push(core.locate(parameter, CODE_NOT_A_MODEL, `${message} ${nonModelAdvice}`, nonModelSeverity));
        if (warn) {
          putSlot(decorator, {
            kind: 'fault',
            paramIndex,
            ...(field === undefined ? {} : { field }),
            reason: message,
          });
        }
      }

      if ((ts.getDecorators(member) ?? []).length > 0 && member.type !== undefined) {
        const returned = modelTypeNode(ts, member.type, true);
        if (returned) {
          const { id, primitive, name } = resolveModelBinding(scope, returned.model, { kind: 'return' }, INTERCEPTOR_NAME);
          if (!primitive && id !== '') {
            returnsSpec = { id, array: returned.array };
            if (cls.name !== undefined) core.loadCodecModule(id, name);
          }
        }
      }

      if (bodySpecs.length > 0 || querySpecs.length > 0 || headerSpecs.length > 0 || returnsSpec !== undefined) {
        const spec: RunicRouteCodecSpec = {
          ...(bodySpecs.length === 0 ? {} : { body: bodySpecs }),
          ...(querySpecs.length === 0 ? {} : { query: querySpecs }),
          ...(headerSpecs.length === 0 ? {} : { headers: headerSpecs }),
          ...(returnsSpec === undefined ? {} : { returns: returnsSpec }),
        };
        pending.push({ methodName, spec });
      }
    }

    if (cls.name === undefined) {
      if (isController || pending.length > 0) {
        diagnostics.push(core.locate(
          cls,
          CODE_ANONYMOUS_CONTROLLER,
          'Anonymous export default class controllers cannot be registered with registerRunicRouteCodec. Give the controller class a name (e.g. export default class MyController).',
          GolemDiagnosticSeverity.Error,
        ));
      }
      return;
    }

    if (pending.length > 0) {
      const className = cls.name.text;
      const registrations = pending.map(({ methodName, spec }) =>
        `${REWRITE_IMPORT_PREFIX}${REGISTER_ROUTE_CODEC}(${className}, ${JSON.stringify(methodName)}, ${JSON.stringify(spec)});`,
      );
      edits.push(insertion(cls.end, `\n${registrations.join('\n')}`));
      core.importName(cls, REGISTER_ROUTE_CODEC, RUNIC_RUNTIME_MODULE);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) visitClass(node);
    ts.forEachChild(node, (child) => { visit(child); return undefined; });
  };
  visit(file);
  return { edits, diagnostics };
}

/** Fills `model.codecData`: the codec of a model carries the query fields that a query string decodes. */
const codecData: CodecDataParticipant = nodeQueryFields;

export const extension: GolemExtension = { rewrite: rewriteRunicFile, hooks: { 'model.codecData': codecData } };
