import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TChild = IModel<{ name: string }>;
export class Child extends model<TChild>() {
  public static constructed = 0;
  constructor(values: Partial<ModelInit<TChild>> = {}) {
    super({ name: "default", ...values });
    Child.constructed += 1;
  }
}