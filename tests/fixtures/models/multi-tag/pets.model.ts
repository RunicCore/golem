import { model, type IModel } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';

export type TCat = IModel<{ kind: 'cat' | 'kitty'; name: string }>;
export type TDog = IModel<{ kind: 'dog'; bark: boolean }>;
export type TOwner = IModel<{ pet: (TCat | TDog) & Discriminator<'kind'>; pets: ((TCat | TDog) & Discriminator<'kind'>)[] }>;

export class Cat extends model<TCat>() {}
export class Dog extends model<TDog>() {}
export class Owner extends model<TOwner>() {}
