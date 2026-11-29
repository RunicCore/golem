
import { model, type IModel } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { encode, decode, removedEncode, removedDecode } from './codecs.js';
export type TItem = IModel<{ id: string & TSerde<typeof removedEncode, typeof removedDecode>; value: string & TSerde<typeof encode, typeof decode> }>;
export type TContainer = IModel<{ first: Omit<TItem, 'id'>; second?: Pick<TItem, 'value'> }>;
export class Item extends model<TItem>() {}
export class Container extends model<TContainer>() {}
