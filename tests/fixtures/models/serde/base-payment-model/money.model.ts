import { model, type IObject, type IModel } from '@exprtlabs/golem/model';

export type TMoney = IObject<{ currency: string; value: string }>;
export type TPayment = IModel<{ id: string; amount: TMoney; note: string }>;
export class Payment extends model<TPayment>() {}
