
import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<{
  readonly name: string;
  readonly nested: { readonly value: string };
}>;
export class Item extends model<TItem>() {}
