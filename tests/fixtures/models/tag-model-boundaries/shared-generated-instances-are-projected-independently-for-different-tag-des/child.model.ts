import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TSharedChild = IModel<{ value: string; extra: number }>;
export class SharedChild extends model<TSharedChild>() {
  constructor(values: Partial<ModelInit<TSharedChild>> = {}) { super(values); }
}