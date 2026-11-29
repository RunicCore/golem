import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TChild = IModel<{ name: string }, { exact: true }>;
export class Child extends model<TChild>() {
  constructor(values: Partial<ModelInit<TChild>> = {}) { super(values); }
}
Object.defineProperty(Child.prototype, "savingState", { value: { dirty: true } });