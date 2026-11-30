import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
export type TPaymentInput = IObject<{ note: string }>;
export type TPaymentFilter = IObject<{ limit?: string }>;
export type TPayment = IModel<{ id: string; note: string }>;
export class Payment extends model<TPayment>() {}