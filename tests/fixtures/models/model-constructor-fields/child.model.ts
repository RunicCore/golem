import { model, type IModel } from '@exprtlabs/golem/model';
export type TChild = IModel<{ name: string }>;
export class Child extends model<TChild>() {}
