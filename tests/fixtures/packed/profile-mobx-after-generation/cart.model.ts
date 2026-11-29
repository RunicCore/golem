import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Money as WireMoney } from '../sdk/index.js';

export type TCart = IModel<{ money: WireMoney; note: string }>;

import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';

export class Cart extends model<TCart>() {
  constructor(values: Partial<ModelInit<TCart>> = {}) {
    super(values);
    asGenObservable(this);
  }
}
