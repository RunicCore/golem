import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { MinProperties } from '@exprtlabs/golem/tags';
import type { TSharedChild } from './child.model.js';
export type TShared = IModel<{ first: Pick<TSharedChild, 'value'> & MinProperties<1>; second: TSharedChild & MinProperties<2> }, { exact: true }>;
export class Shared extends model<TShared>() {
  constructor(values: Partial<ModelInit<TShared>> = {}) { super(values); }
}