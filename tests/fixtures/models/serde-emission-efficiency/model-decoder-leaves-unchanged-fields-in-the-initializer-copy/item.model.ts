import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { decodeCode, encodeCode } from './codecs.js';
export type TItem = IModel<{ title: string; code: string & TSerde<typeof encodeCode, typeof decodeCode> }>;
export class Item extends model<TItem>() {
  constructor(values: Partial<ModelInit<TItem>> = {}) { super(values); }
}