import { model, type IModel, type IObject, type ModelInit } from '@exprtlabs/golem/model';
import type { MinLength, TValidation } from '@exprtlabs/golem/tags';
import { notBlank } from './rules.js';
export type TTrusted = IObject<{ id: string }, { validation: false }>;
export type TChecked = IModel<{ title: string & MinLength<3>; note?: string & TValidation<typeof notBlank> }, { validation: 'sanity' }>;
export type TOuter = IModel<{ inner: TChecked; code: string & MinLength<3> }>;
export class Checked extends model<TChecked>() { constructor(values: Partial<ModelInit<TChecked>> = {}) { super(values); } }
