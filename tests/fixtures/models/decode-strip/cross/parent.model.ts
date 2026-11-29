import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { TChild } from './child.model.js';
export type TParent = IModel<{ id: number; child: TChild; children: TChild[] }>;
export class Parent extends model<TParent>() {
  constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); }
}
