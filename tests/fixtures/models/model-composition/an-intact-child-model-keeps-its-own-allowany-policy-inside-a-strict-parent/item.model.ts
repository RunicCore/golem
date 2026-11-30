
import { model, type IModel } from '@exprtlabs/golem/model';
export type TChild = IModel<{ raw: any }, { allowAny: true }>;
export type TContainer = IModel<{ child: TChild }, { allowAny: false }>;
export class Child extends model<TChild>() {}
export class Container extends model<TContainer>() {}
