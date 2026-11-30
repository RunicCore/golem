import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Contains, Discriminator } from '@exprtlabs/golem/tags';
type Cat = { kind: 'cat'; name: string; lives: number };
type Dog = { kind: 'dog'; name: string; bark: boolean };
export type TZoo = IModel<{ pets: Array<(Cat | Dog) & Discriminator<'kind'>> & Contains<(Cat | Dog) & Discriminator<'kind'>> }>;
export class Zoo extends model<TZoo>() {
  constructor(values: Partial<ModelInit<TZoo>> = {}) { super(values); }
}