import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';
import { asGenObservable } from '@exprtlabs/golem-openapi-ts/mobx';
import { codecIdOf } from './codec-id.js';

// The MobX twins of the typia comparison models: the IModel twins (typia-imodel.model.ts) with `mobx: true`, each class
// observable. MobX defines a declared field as an own accessor and a missing one as an own `undefined`.
export type TMobxFlat = IModel<{
  id: number;
  name: string;
  email: string;
  age: number;
  score: number;
  active: boolean;
  createdAt: Date;
}>;
export class MobxFlat extends model<TMobxFlat>() {
  public constructor(values?: Partial<ModelInit<TMobxFlat>>) { super(values); asGenObservable(this); }
}

export type TMobxAddress = IModel<{
  street: string;
  city: string;
  zip: string;
  lat: number;
  lng: number;
}>;
export class MobxAddress extends model<TMobxAddress>() {
  public constructor(values?: Partial<ModelInit<TMobxAddress>>) { super(values); asGenObservable(this); }
}

export type TMobxOwner = IModel<{
  name: string;
  email: string;
  address: MobxAddress;
}>;
export class MobxOwner extends model<TMobxOwner>() {
  public constructor(values?: Partial<ModelInit<TMobxOwner>>) { super(values); asGenObservable(this); }
}

export type TMobxNested = IModel<{
  id: number;
  owner: MobxOwner;
  billing: MobxAddress;
  shipping: MobxAddress;
  createdAt: Date;
}>;
export class MobxNested extends model<TMobxNested>() {
  public constructor(values?: Partial<ModelInit<TMobxNested>>) { super(values); asGenObservable(this); }
}

export type TMobxCircle = IModel<{ kind: 'circle'; radius: number; at: Date }>;
export class MobxCircle extends model<TMobxCircle>() {
  public constructor(values?: Partial<ModelInit<TMobxCircle>>) { super(values); asGenObservable(this); }
}
export type TMobxRect = IModel<{ kind: 'rect'; width: number; height: number; at: Date }>;
export class MobxRect extends model<TMobxRect>() {
  public constructor(values?: Partial<ModelInit<TMobxRect>>) { super(values); asGenObservable(this); }
}
export type TMobxLabel = IModel<{ kind: 'label'; text: string; at: Date }>;
export class MobxLabel extends model<TMobxLabel>() {
  public constructor(values?: Partial<ModelInit<TMobxLabel>>) { super(values); asGenObservable(this); }
}

export type TMobxUnion = IModel<{
  id: number;
  shape: (MobxCircle | MobxRect | MobxLabel) & Discriminator<'kind'>;
}>;
export class MobxUnion extends model<TMobxUnion>() {
  public constructor(values?: Partial<ModelInit<TMobxUnion>>) { super(values); asGenObservable(this); }
}

export type TMobxItem = IModel<{
  id: number;
  sku: string;
  name: string;
  price: number;
  quantity: number;
  createdAt: Date;
}>;
export class MobxItem extends model<TMobxItem>() {
  public constructor(values?: Partial<ModelInit<TMobxItem>>) { super(values); asGenObservable(this); }
}

export type TMobxArray = IModel<{
  id: number;
  items: MobxItem[];
}>;
export class MobxArray extends model<TMobxArray>() {
  public constructor(values?: Partial<ModelInit<TMobxArray>>) { super(values); asGenObservable(this); }
}

export type TMobxTuple = IModel<{
  id: number;
  row: [number, string, boolean, Date];
  range: [number, number];
}>;
export class MobxTuple extends model<TMobxTuple>() {
  public constructor(values?: Partial<ModelInit<TMobxTuple>>) { super(values); asGenObservable(this); }
}

export type TMobxOptional = IModel<{
  id: number;
  name: string;
  nickname?: string;
  note?: string;
  createdAt: Date;
}>;
export class MobxOptional extends model<TMobxOptional>() {
  public constructor(values?: Partial<ModelInit<TMobxOptional>>) { super(values); asGenObservable(this); }
}

/**
 * The twin factories of this file; the typia comparison builds each MobX value from plain initial data. This is the
 * `TwinFactories` shape of typia/compare-case.ts, written out: the MobX project is generated and compiled from this folder alone.
 */
export const mobxTwins: Readonly<Record<string, { readonly codecId: string; make(init: unknown): object }>> = {
  flat: { codecId: codecIdOf('TMobxFlat'), make(init: Partial<ModelInit<TMobxFlat>>) { return new MobxFlat(init); } },
  nested: { codecId: codecIdOf('TMobxNested'), make(init: Partial<ModelInit<TMobxNested>>) { return new MobxNested(init); } },
  union: { codecId: codecIdOf('TMobxUnion'), make(init: Partial<ModelInit<TMobxUnion>>) { return new MobxUnion(init); } },
  array: { codecId: codecIdOf('TMobxArray'), make(init: Partial<ModelInit<TMobxArray>>) { return new MobxArray(init); } },
  tuple: { codecId: codecIdOf('TMobxTuple'), make(init: Partial<ModelInit<TMobxTuple>>) { return new MobxTuple(init); } },
  optional: { codecId: codecIdOf('TMobxOptional'), make(init: Partial<ModelInit<TMobxOptional>>) { return new MobxOptional(init); } },
};
