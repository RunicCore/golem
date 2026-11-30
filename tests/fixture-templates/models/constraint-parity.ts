import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export function containsSiblingConstraintSource({ tag }: { readonly tag: 'MinContains' | 'MaxContains' }): SourceFragment {
  const constraint = identifier(tag);
  return tsSource`import type { ${constraint} } from '@exprtlabs/golem/tags';
import { model, type IModel } from '@exprtlabs/golem/model';

export type TA = IModel<{ values: string[] & ${constraint}<1> }>;
export class A extends model<TA>() {}
`;
}
