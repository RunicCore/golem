
import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';
export type TChild = IModel<{ name: string & MinLength<2> }>;
export type TParent = IModel<{ projected: Readonly<{ child: TChild; note?: string }> }>;
export class Child extends model<TChild>() {}
export class Parent extends model<TParent>() {
  constructor(values: Partial<ModelInit<TParent>> = {}) { super(values); asGenObservable(this); }
}
