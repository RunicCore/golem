import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import {
  fromWireFormat,
  parse,
  type SerdeOptions,
} from '@exprtlabs/golem/serde';

export type TItem = IModel<{ title: string; value: number }>;
export const café = "prélude";
function optionsFor(value: unknown): SerdeOptions {
  return { validate: value !== undefined };
}
export class Item extends model<TItem>() {
  constructor(values: Partial<ModelInit<TItem>> = {}) { super(values); }

  parseItem(text: string): Item {
    return parse<Item>(text, optionsFor(parse<TItem>(text)));
  }
  fromWireItem(value: unknown): Item {
    return fromWireFormat<Item>(value, { validate: false });
  }
}
