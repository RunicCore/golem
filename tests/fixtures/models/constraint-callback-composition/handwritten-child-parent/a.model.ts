import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Contains, TValidation } from '@exprtlabs/golem/tags';
import type { TChild } from './child.model.js';
import { childPredicate } from './predicates-2.js';

export type TParent = IModel<{
  children?: unknown[] & Contains<TChild & TValidation<typeof childPredicate>>;
}, { allowAny: true }>;

export class Parent extends model<TParent>() {
  constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); }
}
