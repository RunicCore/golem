import { model, type IModel } from '@exprtlabs/golem/model';

export type TItem = IModel<{ title: string; count: number }>;


export class Item extends model<TItem>() {}
