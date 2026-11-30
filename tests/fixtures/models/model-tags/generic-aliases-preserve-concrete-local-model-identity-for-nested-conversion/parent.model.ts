import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { TChild } from './child.model.js';
type Box<T> = { value: T };
export type TParent = IModel<{ child: Box<TChild> }>;
export class Parent extends model<TParent>() {
  constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); }
}