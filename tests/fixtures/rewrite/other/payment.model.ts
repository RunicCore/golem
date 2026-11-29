import { model } from '@exprtlabs/golem/model';

export type TPayment = { id: string };
export class Payment extends model<TPayment>() {}
