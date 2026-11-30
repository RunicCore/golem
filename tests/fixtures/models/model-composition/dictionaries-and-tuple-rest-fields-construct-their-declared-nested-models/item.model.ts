
import { model, type IModel } from '@exprtlabs/golem/model';
export type TVenue = IModel<{ town: string }>;
export type TItem = IModel<{
 dictionary: Record<string, TVenue>;
 tuple: [first: TVenue, ...rest: TVenue[]];
}>;
export class Venue extends model<TVenue>() {}
export class Item extends model<TItem>() {}
