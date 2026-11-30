import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
export type TItem = IModel<{ value: string & MinLength<2>; extra: string & MinLength<4> }>;
export class Item extends model<TItem>() {
  constructor(values: Partial<ModelInit<TItem>> = {}) { super(values); }
}
