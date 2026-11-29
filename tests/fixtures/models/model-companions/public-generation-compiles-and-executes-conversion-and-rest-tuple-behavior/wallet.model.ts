import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Discriminator } from '@exprtlabs/golem/tags';
import type { Money } from './sdk/types.js';

export type TWallet = IModel<{
  money: Money | string;
  mixed: (Money | string | { kind: 'other'; value: number }) & Discriminator<'kind', Money>;
  values: [string, boolean, ...number[]];
}>;

export class Wallet extends model<TWallet>() {}

export const tupleValues: [TWallet['values'], ModelInit<TWallet['values']>, WireFormat<TWallet>['values']] = [
  ['x', true, 1, 2],
  ['x', true],
  ['x', true, 1],
];
