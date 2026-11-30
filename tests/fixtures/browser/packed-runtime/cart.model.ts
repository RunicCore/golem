import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { TSerde, TValidation } from '@exprtlabs/golem/tags';
import type { Money as WireMoney } from '../sdk/index.js';
import type { positive, encode, decode } from './codecs.js';

export type TCart = IModel<{
  money: WireMoney;
  note: string;
  count: number & TValidation<typeof positive>;
  code: number & TSerde<typeof encode, typeof decode>;
}>;

import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';

export class Cart extends model<TCart>() {
  constructor(values: Partial<ModelInit<TCart>> = {}) {
    super(values);
    asGenObservable(this);
  }
}
