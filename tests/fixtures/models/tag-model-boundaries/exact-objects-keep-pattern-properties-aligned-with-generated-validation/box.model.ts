import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { AdditionalProperties, PatternProperties, TValidation } from '@exprtlabs/golem/tags';
import { positive } from './predicates.js';
type Payload = { known?: string } & PatternProperties<{ '^x_': number & TValidation<typeof positive> }> & AdditionalProperties<never>;
export type TPatternBox = IModel<{ payload?: Payload }, { exact: true }>;
export class PatternBox extends model<TPatternBox>() {
  constructor(values: Partial<ModelInit<TPatternBox>> = {}) { super(values); }
}