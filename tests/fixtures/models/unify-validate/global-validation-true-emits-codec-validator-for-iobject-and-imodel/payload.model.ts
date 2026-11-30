import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
export type TAlias = IObject<{ id: string }>;
export type TPayload = IModel<{ title: string }>;
export class Payload extends model<TPayload>() { extra = 1; constructor(values: Partial<ModelInit<TPayload>> = {}) { super(values); } }