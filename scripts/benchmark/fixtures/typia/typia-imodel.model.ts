import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';
import type { TwinFactories } from './compare-case.js';
import { codecIdOf } from './codec-id.js';

// The IModel twins of the typia comparison models (typia-comparison.model.ts): the same fields, declared as IModel, so
// each validated value is a class instance. Nested models are classes, as the models guide declares them.
export type TTwinFlat = IModel<{
  id: number;
  name: string;
  email: string;
  age: number;
  score: number;
  active: boolean;
  createdAt: Date;
}>;
export class TwinFlat extends model<TTwinFlat>() {}

export type TTwinAddress = IModel<{
  street: string;
  city: string;
  zip: string;
  lat: number;
  lng: number;
}>;
export class TwinAddress extends model<TTwinAddress>() {}

export type TTwinOwner = IModel<{
  name: string;
  email: string;
  address: TwinAddress;
}>;
export class TwinOwner extends model<TTwinOwner>() {}

export type TTwinNested = IModel<{
  id: number;
  owner: TwinOwner;
  billing: TwinAddress;
  shipping: TwinAddress;
  createdAt: Date;
}>;
export class TwinNested extends model<TTwinNested>() {}

export type TTwinCircle = IModel<{ kind: 'circle'; radius: number; at: Date }>;
export class TwinCircle extends model<TTwinCircle>() {}
export type TTwinRect = IModel<{ kind: 'rect'; width: number; height: number; at: Date }>;
export class TwinRect extends model<TTwinRect>() {}
export type TTwinLabel = IModel<{ kind: 'label'; text: string; at: Date }>;
export class TwinLabel extends model<TTwinLabel>() {}

export type TTwinUnion = IModel<{
  id: number;
  shape: (TwinCircle | TwinRect | TwinLabel) & Discriminator<'kind'>;
}>;
export class TwinUnion extends model<TTwinUnion>() {}

export type TTwinItem = IModel<{
  id: number;
  sku: string;
  name: string;
  price: number;
  quantity: number;
  createdAt: Date;
}>;
export class TwinItem extends model<TTwinItem>() {}

export type TTwinArray = IModel<{
  id: number;
  items: TwinItem[];
}>;
export class TwinArray extends model<TTwinArray>() {}

export type TTwinTuple = IModel<{
  id: number;
  row: [number, string, boolean, Date];
  range: [number, number];
}>;
export class TwinTuple extends model<TTwinTuple>() {}

export type TTwinOptional = IModel<{
  id: number;
  name: string;
  nickname?: string;
  note?: string;
  createdAt: Date;
}>;
export class TwinOptional extends model<TTwinOptional>() {}

// A value is built from plain initial data; the constructor makes each nested model a class instance.
export const imodelTwins: TwinFactories = {
  flat: { codecId: codecIdOf('TTwinFlat'), make(init: Partial<ModelInit<TTwinFlat>>) { return new TwinFlat(init); } },
  nested: { codecId: codecIdOf('TTwinNested'), make(init: Partial<ModelInit<TTwinNested>>) { return new TwinNested(init); } },
  union: { codecId: codecIdOf('TTwinUnion'), make(init: Partial<ModelInit<TTwinUnion>>) { return new TwinUnion(init); } },
  array: { codecId: codecIdOf('TTwinArray'), make(init: Partial<ModelInit<TTwinArray>>) { return new TwinArray(init); } },
  tuple: { codecId: codecIdOf('TTwinTuple'), make(init: Partial<ModelInit<TTwinTuple>>) { return new TwinTuple(init); } },
  optional: { codecId: codecIdOf('TTwinOptional'), make(init: Partial<ModelInit<TTwinOptional>>) { return new TwinOptional(init); } },
};
