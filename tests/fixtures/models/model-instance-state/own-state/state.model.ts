import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
export type TSmall = IObject<{ title: string }>;
export type TTask = IModel<{ title: string; done?: boolean }>;
export type TBoard = IModel<{ lead: TTask }>;
export type TBag = IModel<{ id: string; [key: string]: unknown }, { allowAny: true }>;
// A dynamic map whose values convert to Dates.
export type TStamps = IModel<{ first: Date; [key: string]: Date }>;
export type TTally = IModel<{ id: string; [key: string]: string }>;
// Models with no declared field: open only by default, and a dynamic map.
export type TEmpty = IModel<{}>;
export type TNote = IModel<{ title: string; data: unknown }, { allowAny: true }>;
export type TFree = IModel<{ [key: string]: unknown }, { allowAny: true }>;
export class Task extends model<TTask>() {
  cache = new Map<string, string>();
  hits: number;
  constructor(values: Partial<ModelInit<TTask>> = {}) { super(values); this.hits = 3; }
  get label(): string { return `task:${this.title}`; }
}
export class Board extends model<TBoard>() {
  constructor(values: Partial<ModelInit<TBoard>> = {}) { super(values); }
}
export class Bag extends model<TBag>() {
  constructor(values: Partial<ModelInit<TBag>> = {}) { super(values); }
}
export class Tally extends model<TTally>() {
  constructor(values: Partial<ModelInit<TTally>> = {}) { super(values); }
}
export class Empty extends model<TEmpty>() {
  constructor(values: Partial<ModelInit<TEmpty>> = {}) { super(values); }
}
export class Free extends model<TFree>() {
  constructor(values: Partial<ModelInit<TFree>> = {}) { super(values); }
}
export class Note extends model<TNote>() {
  constructor(values: Partial<ModelInit<TNote>> = {}) { super(values); }
}
export class Stamps extends model<TStamps>() {
  constructor(values: Partial<ModelInit<TStamps>> = {}) { super(values); }
}
