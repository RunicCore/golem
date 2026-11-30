import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import { getValidator } from '@exprtlabs/golem/validation';

export type TAccount = IModel<{ id: string; active: boolean }>;

export class Account extends model<TAccount>() {
  constructor(values: Partial<ModelInit<TAccount>> = {}) {
    super(values);
    getValidator(this).extend({ id: value => value.length > 0 });
  }
}
