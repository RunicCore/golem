// #region date-field
import { model, type IModel } from '@exprtlabs/golem/model';

export type TReminder = IModel<{
  title: string;
  remindAt: Date;
}>;

export class Reminder extends model<TReminder>() {}
// #endregion date-field
