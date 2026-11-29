import { model, type IModel } from '@exprtlabs/golem/model';

export type TOrder = IModel<{ id: string; total: number }>;
export class PurchaseOrder extends model<TOrder>() {}
export class RushOrder extends PurchaseOrder {}
