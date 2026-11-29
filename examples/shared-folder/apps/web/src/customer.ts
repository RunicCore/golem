// #region web-class
import { model } from '@exprtlabs/golem/model';
import type { TCustomer } from '../../../shared/customer.model.js';

// The web app extends the shared model without importing any generated file.
export class Customer extends model<TCustomer>() {
  public label(): string {
    return `${this.name}, ${this.address.city}`;
  }
}
// #endregion web-class
