
import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<{ id: string }>;
export class Item extends model<TItem>() { get label() { return this.id; } }
