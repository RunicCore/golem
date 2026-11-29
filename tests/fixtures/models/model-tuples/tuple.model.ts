import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TTuple = IModel<{
  required: [string, number];
  maybe: [string, number?];
  nested?: [string, number?];
  rest: [string, ...number[], boolean];
  dated?: [string, ...Date[], Date];
  when?: string | Date[];
  pair?: string | [Date];
// A JSON Schema cannot validate `rest` and `dated` in order (RUNM1021), so this model keeps its shape with validation off.
}, { validation: false }>;
export class Tuple extends model<TTuple>() {
  constructor(values: Partial<ModelInit<TTuple>> = {}) { super(values); }
}
