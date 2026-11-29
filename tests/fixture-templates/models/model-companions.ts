import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export type CompanionModelName = 'Empty' | 'Scalar' | 'Nested';

const fields: Readonly<Record<CompanionModelName, SourceFragment>> = {
  Empty: tsSource`{}`,
  Scalar: tsSource`{ title: string }`,
  Nested: tsSource`{ data: { title: string } }`,
};

export function companionModelSource({ name, mobx }: { readonly name: CompanionModelName; readonly mobx: boolean }): SourceFragment {
  const modelName = identifier(name);
  const mobxImport = mobx ? tsSource`import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';\n` : tsSource``;
  const observable = mobx ? tsSource`    asGenObservable(this);\n` : tsSource``;
  return tsSource`import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
${mobxImport}
export type T${modelName} = IModel<${fields[name]}>;
export class ${modelName} extends model<T${modelName}>() {
  constructor(values?: ModelInit<T${modelName}>) {
    super(values);
${observable}  }
}
`;
}
