import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Contains, DependentSchemas } from '@exprtlabs/golem/tags';
import type { TChild } from './child.model.js';
export type TParent = IModel<{ children: Array<TChild> & Contains<TChild>; metadata: { children: Array<TChild>; mode?: 'loaded' } & DependentSchemas<{ mode: { children: Array<TChild> } }> }>;
export class Parent extends model<TParent>() {
  constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); }
}