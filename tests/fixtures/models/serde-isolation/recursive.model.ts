import { model, type IModel, type IObject } from '@exprtlabs/golem/model';

export type TNode = IModel<{ label: string; children: TNode[] }>;
export class Node extends model<TNode>() {}
export type TTree = IObject<{ next?: TTree; meta?: unknown }, { allowAny: true }>;
export type TRecord = IObject<{ payload: unknown }, { allowAny: true }>;
export type TShelf = IObject<{ owner: TMerchant; extras: Record<string, unknown> }, { allowAny: true }>;
export type TMerchant = IObject<{ id: string }>;
