import { model, type IModel } from '@exprtlabs/golem/model';

export type TTuple = IModel<{
  required: [string, number];
  maybe: [string, number?];
  rest: [string, ...number[], boolean];
  dated?: [string, ...Date[], Date];
  labeled: readonly [head: string, ...middle: number[], tail: boolean];
}, { validation: false }>;

export class Tuple extends model<TTuple>() {}
