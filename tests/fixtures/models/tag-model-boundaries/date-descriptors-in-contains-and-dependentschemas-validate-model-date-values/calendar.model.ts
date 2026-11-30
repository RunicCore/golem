import { model, type IModel, type ModelInit } from '@exprtlabs/golem/model';
import type { Contains, DependentSchemas } from '@exprtlabs/golem/tags';
export type TCalendar = IModel<{ dates: Array<Date> & Contains<Date>; metadata: { dates: Array<Date>; mode?: 'dated' } & DependentSchemas<{ mode: { dates: Array<Date> } }> }>;
export class Calendar extends model<TCalendar>() {
  constructor(values: Partial<ModelInit<TCalendar>> = {}) { super(values); }
}