import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<{ label: string }>;
export class Item extends model<TItem>() {}