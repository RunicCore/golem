import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export function scaleModelSource({ index }: { readonly index: number }): SourceFragment {
  const name = identifier(`Item${index}`);
  return tsSource`import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
export type T${name} = IModel<{ label: string & MinLength<3>; count: number }>;
export class ${name} extends model<T${name}>() {}`;
}
