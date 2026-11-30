// #region split-model
import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';
import type { Integer, Minimum } from '@exprtlabs/golem/tags';
import { action } from 'mobx';

// The number of instalments that a payment splits into.
export type TSplitEditor = IModel<{ parts: number & Integer & Minimum<1> }>;

export class SplitEditor extends model<TSplitEditor>() {
  public constructor(values: Partial<ModelInit<TSplitEditor>> = {}) {
    super({ parts: 1, ...values });
    asGenObservable(this, { setParts: action });
  }

  public setParts(parts: number): void {
    this.parts = parts;
  }
}
// #endregion split-model
