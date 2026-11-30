
import { model, type IModel } from '@exprtlabs/golem/model';
export type TItem = IModel<
  { id: string; count: number } &
  { nested: { enabled: boolean } }
>;
export class Item extends model<TItem>() {}
