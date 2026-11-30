import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export interface TaggedModelSourceOptions {
  readonly name: string;
  readonly fields: SourceFragment;
  readonly options?: SourceFragment;
  readonly imports?: SourceFragment;
}

export function taggedModelSource({ name, fields, options, imports }: TaggedModelSourceOptions): SourceFragment {
  const modelName = identifier(name);
  const typeName = identifier(`T${name}`);
  const typeOptions = options ? tsSource`, ${options}` : tsSource``;
  const importPrelude = imports ? tsSource`${imports}\n` : tsSource``;
  return tsSource`${importPrelude}import { model, type IModel } from '@exprtlabs/golem/model';
export type ${typeName} = IModel<{ ${fields} }${typeOptions}>;
export class ${modelName} extends model<${typeName}>() {}
`;
}
