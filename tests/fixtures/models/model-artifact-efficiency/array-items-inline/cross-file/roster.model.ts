import { model, type IModel } from '@exprtlabs/golem/model';
import type { TDepartment } from './department.model.js';

export type TRoster = IModel<{ departments: TDepartment[] }>;
export class Roster extends model<TRoster>() {}
