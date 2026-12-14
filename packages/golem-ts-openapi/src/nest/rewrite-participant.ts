// The rewrite participant of the nest extension (the extension entry `./nest-extension`). Core runs it for each source file when a ts-openapi block turns on
// `extensions: { nest: {} }`, in golem check, golem build, Vite, esbuild and the Node loader alike. It stamps the codec of a `@Body()` or `@Query()` parameter
// and of a return, swaps a whole `@Headers()` model for the decorator that reads the decoded headers, and reports the inputs that `NestModelInterceptor` would
// reject. It uses the TypeScript seam that core passes and never picks TypeScript itself.
import type { CodecDataParticipant } from '@exprtlabs/golem-model/plan';
import type * as ts from '@exprtlabs/golem/internal/ts';
import { GolemDiagnosticSeverity } from '@exprtlabs/golem/generator-api';
import type { GolemDiagnostic, GolemExtension, RewriteParticipantInput, RewriteParticipantResult } from '@exprtlabs/golem/generator-api';
import { REWRITE_IMPORT_PREFIX, type RewriteEdit } from '@exprtlabs/golem/rewrite';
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
} from './binding-analysis.js';
import { NEST_COMMON, OWN_PACKAGE } from './packages.js';
import { nodeQueryFields } from './query-fields.js';

/** The module that exports the decorators the stamps name. */
const NEST_MODULE = '@exprtlabs/golem-ts-openapi/internal/nest-runtime';
const NEST_PACKAGES: readonly string[] = [NEST_COMMON];
const NEST_PARAMETER_DECORATORS: readonly string[] = ['Body', 'Query'];
const NEST_CODEC_DECORATOR = 'nestModelCodec';
const NEST_UNION_DECORATOR = 'nestModelUnion';
const NEST_RETURN_DECORATOR = 'nestModelReturn';
const NEST_HEADERS_DECORATOR = 'nestModelHeaders';

/** Whether the node carries the decorator `name` of this package, plainly or under an alias; a decorator of that name from another package is not it. */
function hasDecorator({ ts, checker }: RewriteScope, node: ts.Node, name: string): boolean {
  return (ts.getDecorators(node) ?? []).some((decorator) => {
    const identity = decoratorIdentity(checker, decorator, [OWN_PACKAGE]);
    return identity.name === name && identity.packageName === OWN_PACKAGE;
  });
}

/** The edits, imports, codec loads and diagnostics of the NestJS side for one file. `nonModelInputs` is the validated option of the extension. */
function rewriteFile(input: RewriteParticipantInput): RewriteParticipantResult {
  const { ts, checker, file, root, core } = input;
  const scope: RewriteScope = { ts, checker, core, root, file };
  const warn = input.options.nonModelInputs === 'warn';
  const edits: RewriteEdit[] = [];
  const diagnostics: GolemDiagnostic[] = [];
  const nonModelSeverity = warn ? GolemDiagnosticSeverity.Warning : GolemDiagnosticSeverity.Error;
  const nonModelAdvice = warn
    ? 'Generation continues, because golem.yaml sets nonModelInputs: warn.'
    : 'An app with its own interceptor can set nonModelInputs: warn on the nest extension in golem.yaml.';
  const bindParameter = (typeNode: ts.TypeNode, decorator: string): ModelBinding =>
    resolveModelBinding(scope, typeNode, { kind: 'input', text: decorator === 'Query' });

  /** The inputs of one handler that the interceptor converts together: `handlerInputFaults` reports the limits they set on each other. */
  const visitHandler = (method: ts.MethodDeclaration): void => {
    const inputs: HandlerInput[] = [];
    method.parameters.forEach((parameter, paramIndex) => {
      const found = parameterDecoratorOf(scope, parameter, NEST_PACKAGES, NEST_PARAMETER_DECORATORS);
      if (!parameter.type || found === undefined) return;
      const { node, name: decorator } = found;
      const binding = bindParameter(parameter.type, decorator);
      const field = staticDecoratorKey(checker, node);
      // A type that is no model, or a union in one field, has its own report; the interceptor throws on it before it compares anything.
      if (inputConversion(binding, field) !== 'converted') return;
      inputs.push({ parameter, paramIndex, decorator, node, field, array: binding.array, model: handlerInputModel(binding) });
    });
    for (const { parameter, message } of handlerInputFaults(file, inputs)) {
      diagnostics.push(core.locate(parameter, CODE_NOT_A_MODEL, `${message} ${nonModelAdvice}`, nonModelSeverity));
    }
  };

  /**
   * A whole `@Headers()` parameter of a golem model gets `@nestModelHeaders(id)` in place of the decorator: Nest reads `request.headers`
   * for a header parameter and runs no pipe on it, so the swap hands the handler the headers that an interceptor decoded. Any other type, and
   * `@Headers('name')`, stay as written and report nothing.
   */
  const visitHeaders = (parameter: ts.ParameterDeclaration, decoratorNode: ts.Decorator, typeNode: ts.TypeNode): void => {
    const { id, golemModel, label, array, name, defaultExport } = resolveModelBinding(scope, typeNode, { kind: 'headers' });
    if (array) return;
    if (id === '') {
      if (golemModel) diagnostics.push(core.locate(typeNode, CODE_NO_CODEC, defaultExport
        ? `@Headers() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
        : `@Headers() type ${label} has no unique codec id; run golem generate`));
      return;
    }
    for (const field of headerFields(scope, checker.getTypeFromTypeNode(typeNode)).filter((field) => field !== field.toLowerCase())) {
      diagnostics.push(core.locate(typeNode, CODE_HEADER_FIELD_CASE,
        `The field "${field}" of the @Headers() model ${label} has an uppercase letter, so no request carries it: Node lowercases the name of each header, and golem matches field names exactly. Rename the field to "${field.toLowerCase()}".`));
    }
    edits.push({ start: decoratorNode.getStart(file), end: decoratorNode.end, expect: decoratorNode.getText(file), text: `@${REWRITE_IMPORT_PREFIX}${NEST_HEADERS_DECORATOR}(${JSON.stringify(id)})` });
    core.importName(parameter, NEST_HEADERS_DECORATOR, NEST_MODULE);
    core.loadCodecModule(id, name);
  };

  /** A `@Body()` or `@Query()` parameter of a model gets `@nestModelCodec(id)` before its name, and one of a tagged union of models `@nestModelUnion(tag, variants)`. */
  const visitParameter = (parameter: ts.ParameterDeclaration): void => {
    const { type } = parameter;
    const headers = type === undefined ? undefined : wholeHeadersDecoratorOf(scope, parameter, NEST_PACKAGES);
    if (type !== undefined && headers !== undefined) { visitHeaders(parameter, headers, type); return; }
    const found = parameterDecoratorOf(scope, parameter, NEST_PACKAGES, NEST_PARAMETER_DECORATORS);
    if (!parameter.type || found === undefined || hasDecorator(scope, parameter, NEST_CODEC_DECORATOR) || hasDecorator(scope, parameter, NEST_UNION_DECORATOR)) return;
    const { node: decoratorNode, name: decorator } = found;
    const typeNode = parameter.type;
    const binding = bindParameter(typeNode, decorator);
    const { id, golemModel, label, array, name, defaultExport, union, unionFault } = binding;
    // A union converts as a whole input only; golem describes no array of a union and no one-field union.
    const conversion = inputConversion(binding, staticDecoratorKey(checker, decoratorNode));
    if (conversion !== 'converted') {
      const [reason, advice] = unionFault
        ? unionFault
        : conversion === 'unsupported-union'
          ? ['is a union of golem models, which NestModelInterceptor converts only as a whole input', `Declare the parameter as the union itself in a whole @${decorator}(), or as one model.`]
          : ['is not a golem model', 'Declare the input as a golem model (IModel or IObject), or bind one field of a model type.'];
      if (golemModel && !unionFault && conversion === 'no-model') diagnostics.push(core.locate(typeNode, CODE_NO_CODEC, defaultExport
        ? `@${decorator}() type ${label} is the default export of its file, which has no codec id; golem generate cannot add one. Export the class by name (export class ${label}) and import it by name.`
        : `@${decorator}() type ${label} has no unique codec id; run golem generate`));
      else diagnostics.push(core.locate(typeNode, CODE_NOT_A_MODEL,
        `${label} ${reason}, and NestModelInterceptor answers HTTP 500 for a @${decorator}() parameter of that type. ${advice} ${nonModelAdvice}`,
        nonModelSeverity));
      return;
    }
    if (union) {
      edits.push(insertion(parameter.name.getStart(file), `@${REWRITE_IMPORT_PREFIX}${NEST_UNION_DECORATOR}(${JSON.stringify(union.property)}, ${JSON.stringify(union.variants.map((variant) => [variant.values, variant.id]))}) `));
      core.importName(parameter, NEST_UNION_DECORATOR, NEST_MODULE);
      for (const variant of union.variants) core.loadCodecModule(variant.id, variant.name);
    } else {
      edits.push(insertion(parameter.name.getStart(file), `@${REWRITE_IMPORT_PREFIX}${NEST_CODEC_DECORATOR}(${JSON.stringify(id)}${array ? ', true' : ''}) `));
      core.importName(parameter, NEST_CODEC_DECORATOR, NEST_MODULE);
      core.loadCodecModule(id, name);
    }
  };

  /**
   * A class method with a decorator that returns a model gets `@nestModelReturn(id[, true])` before its other decorators.
   * The interceptor reads it for an HTTP handler only, and a handler always carries the decorator that sets its route,
   * a composed one such as `applyDecorators(Get())` included. A method with no decorator is no handler, and gets none.
   */
  const visitMethod = (method: ts.MethodDeclaration): void => {
    // A decorator is a syntax error on an object literal method, an abstract method and an overload signature.
    if (!method.type || !method.body || !ts.isClassLike(method.parent) || (ts.getDecorators(method) ?? []).length === 0) return;
    const returned = modelTypeNode(ts, method.type, true);
    if (!returned || hasDecorator(scope, method, NEST_RETURN_DECORATOR)) return;
    const { id, primitive, name } = resolveModelBinding(scope, returned.model, { kind: 'return' });
    if (primitive || id === '') return;
    edits.push(insertion(method.getStart(file), `@${REWRITE_IMPORT_PREFIX}${NEST_RETURN_DECORATOR}(${JSON.stringify(id)}${returned.array ? ', true' : ''}) `));
    core.importName(method, NEST_RETURN_DECORATOR, NEST_MODULE);
    core.loadCodecModule(id, name);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isParameter(node)) visitParameter(node);
    else if (ts.isMethodDeclaration(node)) { visitMethod(node); visitHandler(node); }
    ts.forEachChild(node, (child) => { visit(child); return undefined; });
  };
  visit(file);
  return { edits, diagnostics };
}

/** Fills `model.codecData` (the hook name is plain text, as a third party writes it): the codec of a model carries the query fields that a query string decodes. */
const codecData: CodecDataParticipant = nodeQueryFields;

export const extension: GolemExtension = { rewrite: rewriteFile, hooks: { 'model.codecData': codecData } };
