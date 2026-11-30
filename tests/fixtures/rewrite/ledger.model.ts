import { model } from '@exprtlabs/golem/model';

export type TLedger = { id: string };
export class Ledger extends model<TLedger>() {}
export class AdminLedger extends model<TLedger>() {}
export class RushLedger extends AdminLedger {}
