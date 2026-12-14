// The rewrite participant of the runic extension (the extension entry `./runic-extension`).
// Emits WeakMap bottom-of-class registrations (`registerRunicRouteCodec`) for `@runic/core` controllers without Reflect metadata or NestJS/RxJS dependencies.
import type { CodecDataParticipant } from '@exprtlabs/golem-model/plan';
import type * as ts from '@exprtlabs/golem/internal/ts';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import type { GolemDiagnostic, GolemExtension, RewriteParticipantInput, RewriteParticipantResult } from '@exprtlabs/golem/generator-api';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
import { literalPropertyName } from '@exprtlabs/golem/internal/static-value';
import { decoratorIdentity, staticDecoratorKey } from '@exprtlabs/golem/internal/type-analysis';
import {
  CODE_HEADER_FIELD_CASE,
  CODE_NO_CODEC,
  CODE_NOT_A_MODEL,
  handlerInputFaults,
  handlerInputModel,
  headerFields,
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
const RUNIC_ROUTE_DECORATORS: ReadonlySet<string> = new Set([
  'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'All',
]);
const INTERCEPTOR_NAME = 'CoreValidationInterceptor';

function hasRunicDecorator({ ts, checker }: RewriteScope, node: ts.Node, predicate: (name: string) => boolean): boolean {
  return (ts.getDecorators(node) ?? []).some((decorator) => {
    const { name, packageName } = decoratorIdentity(checker, decorator, RUNIC_CATALOG.httpPackages);
    return packageName !== undefined && RUNIC_CATALOG.httpPackages.includes(packageName) && name !== undefined && predicate(name);
  });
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
    if (cls.name === undefined) return;
    const isController = hasRunicDecorator(scope, cls, (name) => name === 'Controller');
    const registrations: string[] = [];

    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member) || !member.body) continue;
      if (member.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword)) continue;
      const methodName = literalPropertyName(member.name);
      if (methodName === undefined) continue;

      let bodySpec: RunicInputSpec | undefined;
      let querySpec: RunicInputSpec | undefined;
      let headersSpec: RunicInputSpec | undefined;
      let returnsSpec: RunicReturnSpec | undefined;
      const inputs: HandlerInput[] = [];

      const setSlot = (decorator: string, spec: RunicInputSpec): void => {
        if (decorator === 'Body') bodySpec = spec;
        else if (decorator === 'Query') querySpec = spec;
      };

      member.parameters.forEach((parameter, paramIndex) => {
        const { type } = parameter;
        const headersDecorator = type === undefined ? undefined : wholeHeadersDecoratorOf(scope, parameter, RUNIC_CATALOG.httpPackages);
        if (type !== undefined && headersDecorator !== undefined) {
          const { id, golemModel, label, array, name, defaultExport } = resolveModelBinding(scope, type, { kind: 'headers' }, INTERCEPTOR_NAME);
          if (array) return;
          if (id === '') {
            if (golemModel) {
              diagnostics.push(core.locate(type, CODE_NO_CODEC, defaultExport
                ? `@Headers() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
                : `@Headers() type ${label} has no unique codec id; run golem generate`));
            }
            return;
          }
          for (const field of headerFields(scope, checker.getTypeFromTypeNode(type)).filter((field) => field !== field.toLowerCase())) {
            diagnostics.push(core.locate(type, CODE_HEADER_FIELD_CASE,
              `The field "${field}" of the @Headers() model ${label} has an uppercase letter, so no request carries it: Node lowercases the name of each header, and golem matches field names exactly. Rename the field to "${field.toLowerCase()}".`));
          }
          headersSpec = { kind: 'codec', paramIndex, id, array: false };
          core.loadCodecModule(id, name);
          return;
        }

        const found = parameterDecoratorOf(scope, parameter, RUNIC_CATALOG.httpPackages, RUNIC_PARAMETER_DECORATORS);
        if (!type || found === undefined) return;
        const { node: decoratorNode, name: decorator } = found;
        const binding = bindParameter(type, decorator);
        const { id, golemModel, label, array, name, defaultExport, union, unionFault } = binding;
        const field = staticDecoratorKey(checker, decoratorNode);
        const conversion = inputConversion(binding, field);
        if (conversion !== 'converted') {
          const [reason, advice] = unionFault
            ? unionFault
            : conversion === 'unsupported-union'
              ? [`is a union of golem models, which ${INTERCEPTOR_NAME} converts only as a whole input`, `Declare the parameter as the union itself in a whole @${decorator}(), or as one model.`]
              : ['is not a golem model', 'Declare the input as a golem model (IModel or IObject), or bind one field of a model type.'];
          if (golemModel && !unionFault && conversion === 'no-model') {
            diagnostics.push(core.locate(type, CODE_NO_CODEC, defaultExport
              ? `@${decorator}() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
              : `@${decorator}() type ${label} has no unique codec id; run golem generate`));
          } else {
            diagnostics.push(core.locate(type, CODE_NOT_A_MODEL,
              `${label} ${reason}, and ${INTERCEPTOR_NAME} answers HTTP 500 for a @${decorator}() parameter of that type. ${advice} ${nonModelAdvice}`,
              nonModelSeverity));
            if (warn) {
              setSlot(decorator, { kind: 'fault', paramIndex, reason: `${label} ${reason}` });
            }
          }
          return;
        }

        inputs.push({ parameter, paramIndex, decorator, node: decoratorNode, field, array, model: handlerInputModel(binding) });
        if (union) {
          setSlot(decorator, {
            kind: 'union',
            paramIndex,
            property: union.property,
            variants: union.variants.map((variant) => [variant.values, variant.id]),
          });
          for (const variant of union.variants) core.loadCodecModule(variant.id, variant.name);
        } else {
          setSlot(decorator, { kind: 'codec', paramIndex, id, array });
          core.loadCodecModule(id, name);
        }
      });

      for (const { parameter, paramIndex, decorator, message } of handlerInputFaults(file, inputs, INTERCEPTOR_NAME, 'Runic')) {
        diagnostics.push(core.locate(parameter, CODE_NOT_A_MODEL, `${message} ${nonModelAdvice}`, nonModelSeverity));
        if (warn) {
          setSlot(decorator, { kind: 'fault', paramIndex, reason: message });
        }
      }

      const isRouteMethod = hasRunicDecorator(scope, member, (name) => RUNIC_ROUTE_DECORATORS.has(name))
        || (isController && (ts.getDecorators(member) ?? []).length > 0);
      if (isRouteMethod && member.type) {
        const returned = modelTypeNode(ts, member.type, true);
        if (returned) {
          const { id, primitive, name } = resolveModelBinding(scope, returned.model, { kind: 'return' }, INTERCEPTOR_NAME);
          if (!primitive && id !== '') {
            returnsSpec = { id, array: returned.array };
            core.loadCodecModule(id, name);
          }
        }
      }

      if (bodySpec !== undefined || querySpec !== undefined || headersSpec !== undefined || returnsSpec !== undefined) {
        const spec: RunicRouteCodecSpec = {
          ...(bodySpec === undefined ? {} : { body: bodySpec }),
          ...(querySpec === undefined ? {} : { query: querySpec }),
          ...(headersSpec === undefined ? {} : { headers: headersSpec }),
          ...(returnsSpec === undefined ? {} : { returns: returnsSpec }),
        };
        registrations.push(
          `${REWRITE_IMPORT_PREFIX}${REGISTER_ROUTE_CODEC}(${cls.name.text}, ${JSON.stringify(methodName)}, ${JSON.stringify(spec)});`,
        );
      }
    }

    if (registrations.length > 0) {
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
