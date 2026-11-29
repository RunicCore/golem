import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TChild = IModel<{ name: string }, { exact: true }>;
export class Child extends model<TChild>() {
  public readonly savingState = { dirty: true };
  constructor(values: Partial<ModelInit<TChild>> = {}) { super(values); }
}
