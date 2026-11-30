import { tsSource, type SourceFragment } from '../../source-template.js';

export function prototypeFieldsModelSource(options: {
  readonly mobx?: boolean;
}): SourceFragment {
  const mobxImport = options.mobx
    ? tsSource`import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';\n`
    : tsSource``;
  const mobxInitialization = options.mobx ? tsSource`\n    asGenObservable(this);` : tsSource``;
  return tsSource`import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
${mobxImport}export type TItem = IModel<{
  label: string;
  dictionary: Record<string, string>;
  nested: { value: number };
}>;
export class Item extends model<TItem>() {
  constructor(values?: ModelInit<TItem>) {
    super(values);
    ${mobxInitialization}
  }
}
`;
}
