import { model, type IModel } from '@exprtlabs/golem/model';
import type { Money } from './sdk/index.js';

export type TWallet = IModel<{ coins: Money[] }>;
export class Wallet extends model<TWallet>() {}
