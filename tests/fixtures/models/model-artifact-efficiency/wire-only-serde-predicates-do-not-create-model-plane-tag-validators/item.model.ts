import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { encode, decode } from './codecs.js';
export type TItem = IModel<{ value: number & TSerde<typeof encode, typeof decode> }>;
export class Item extends model<TItem>() {
  constructor(values: Partial<ModelInit<TItem>> = {}) { super(values); }
}
