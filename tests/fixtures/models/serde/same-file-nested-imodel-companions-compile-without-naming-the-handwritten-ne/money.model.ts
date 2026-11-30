import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<{ sku: string; quantity: number }>;
export type TCollection = IModel<{ id: string; items: TItem[] }>;
export class Item extends model<TItem>() {}
export class Collection extends model<TCollection>() {}