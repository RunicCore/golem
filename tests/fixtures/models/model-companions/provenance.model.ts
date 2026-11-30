import { model as modelBase, type ModelInit } from '@exprtlabs/golem/model';
import type * as ContractNamespace from './contracts.js';
import type { ReexportedObject } from './contracts.js';
import { fromWireFormat } from '@exprtlabs/golem/serde';

export type TProvenance = ContractNamespace.ReexportedModel<{ title: string }>;
export type TPlain = ReexportedObject<{ label: string }>;
export class Provenance extends modelBase<TProvenance>() {
  constructor(values: Partial<ModelInit<TProvenance>> = {}) { super(values); }
}
export const model = fromWireFormat<Provenance>({ title: "model" });
export const plain = fromWireFormat<TPlain>({ label: "plain" });
