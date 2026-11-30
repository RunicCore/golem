import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
import type { TValidation } from '@exprtlabs/golem/tags';
import { notBlank } from './predicates.js';
export type TChild = IObject<{ secret: string }, { validation: false }>;
export type TParent = IModel<{ child: TChild; note: string & TValidation<typeof notBlank> }>;
export class Parent extends model<TParent>() { constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); } }