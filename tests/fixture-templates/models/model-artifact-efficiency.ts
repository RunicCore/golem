import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export function duplicateLocalNameReferenceModelSource(options: {
  readonly valueType: 'string' | 'number';
}): SourceFragment {
  return tsSource`
import { model, type IModel } from '@exprtlabs/golem/model';
import type { Contains } from '@exprtlabs/golem/tags';
export type TChild = IModel<{ value: ${identifier(options.valueType)} }>;
export type TParent = IModel<{ children: unknown[] & Contains<TChild> }, { allowAny: true }>;
export class Child extends model<TChild>() {}
export class Parent extends model<TParent>() {}
`;
}
