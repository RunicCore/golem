
import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<{ child: IModel<{ value: string }> }>;
export class Item extends model<TItem>() {}
