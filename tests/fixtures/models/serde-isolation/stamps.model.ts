import { model, type IModel } from '@exprtlabs/golem/model';

export type TStamps = IModel<{ id: string; at: Date; label?: string; stamps: Record<string, Date> }>;
export class Stamps extends model<TStamps>() {}
