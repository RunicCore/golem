import { model, type IModel } from '@exprtlabs/golem/model';

export type TPayment = IModel<{ id: string; amount: number }>;
export class Payment extends model<TPayment>() {}
export class AdminPayment extends model<TPayment>() {
  get admin(): boolean { return true; }
}
export class RushPayment extends AdminPayment {}

export type TLedger = IModel<{ first: Payment; second: AdminPayment; third: TPayment }>;
export class Ledger extends model<TLedger>() {}
