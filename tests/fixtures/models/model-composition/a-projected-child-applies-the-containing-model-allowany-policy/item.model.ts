
import { model, type IModel } from '@exprtlabs/golem/model';
export type TLeaf = IModel<{ id: string; raw: any }, { allowAny: true }>;
export type TContainer = IModel<{ child: Omit<TLeaf, 'id'> }, { allowAny: false }>;
export class Leaf extends model<TLeaf>() {}
export class Container extends model<TContainer>() {}
