import { model, type IModel } from '@exprtlabs/golem/model';
export type TMember = IModel<{ id: number; emails: string[]; ip: [number, number, number, number] }>;
export class Member extends model<TMember>() {}
