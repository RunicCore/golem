import { model, type IModel } from '@exprtlabs/golem/model';
export type TAccount = IModel<{ id: number; code: string }>;
export type TCustomer = IModel<{ id: number; account: TAccount | null }>;
export class Account extends model<TAccount>() {}
export class Customer extends model<TCustomer>() {}