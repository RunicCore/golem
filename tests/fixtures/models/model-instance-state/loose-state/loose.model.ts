import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { AdditionalProperties } from '@exprtlabs/golem/tags';
// The project sets exact: false, so a model with no tag is open by default and declares no map.
export type TLoose = IModel<{ id: string }>;
export type TLooseNote = IModel<{ title: string; data: unknown }, { allowAny: true }>;
// An explicit additionalProperties tag: the extra keys are data.
export type TOpen = IModel<{ id: string } & AdditionalProperties<unknown>>;
export type TShape = IModel<{ tagged: { known: string } & AdditionalProperties<unknown>; plain: { known: string } }>;
// The values of the tag are Dates, converted like the values of an index signature.
export type TStamped = IModel<{ id: string } & AdditionalProperties<Date>>;
export class Loose extends model<TLoose>() {
  constructor(values: Partial<ModelInit<TLoose>> = {}) { super(values); }
}
export class LooseNote extends model<TLooseNote>() {
  constructor(values: Partial<ModelInit<TLooseNote>> = {}) { super(values); }
}
export class Open extends model<TOpen>() {
  constructor(values: Partial<ModelInit<TOpen>> = {}) { super(values); }
}
export class Shape extends model<TShape>() {
  constructor(values: Partial<ModelInit<TShape>> = {}) { super(values); }
}
export class Stamped extends model<TStamped>() {
  constructor(values: Partial<ModelInit<TStamped>> = {}) { super(values); }
}
