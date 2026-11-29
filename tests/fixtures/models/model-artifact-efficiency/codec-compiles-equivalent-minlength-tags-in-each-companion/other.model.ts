import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
export type TOther = IModel<{ value: string & MinLength<2> }>;
export class Other extends model<TOther>() {}