import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
export type TTupleRestLast = IModel<{
  required: [string, number];
  maybe: [string, number?];
  nested?: [string, number?];
  rest: [string, boolean, ...number[]];
  dated?: [string, Date, ...Date[]];
  when?: string | Date[];
  pair?: string | [Date];
}>;
export class TupleRestLast extends model<TTupleRestLast>() {
  constructor(values: Partial<ModelInit<TTupleRestLast>> = {}) { super(values); }
}
