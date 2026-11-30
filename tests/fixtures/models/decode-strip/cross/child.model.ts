import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TChild = IModel<{ name: string }>;
export class Child extends model<TChild>() {
  constructor(values: Partial<ModelInit<TChild>> = {}) { super(values); }
}
