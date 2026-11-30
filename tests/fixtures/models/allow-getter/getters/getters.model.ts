import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
export type TPlain = IObject<{ title: string; count?: number }>;
export type TOuter = IObject<{ inner: TPlain }>;
export type TCard = IModel<{ title: string; count?: number }>;
export type TTally = IModel<{ id: string; [key: string]: string }>;
export class Card extends model<TCard>() {
  constructor(values: Partial<ModelInit<TCard>> = {}) { super(values); }
}
export class Tally extends model<TTally>() {
  constructor(values: Partial<ModelInit<TTally>> = {}) { super(values); }
}
