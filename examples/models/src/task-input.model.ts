// #region custom-rule
import { model, type IModel } from '@exprtlabs/golem/model';
import type { TaskTitle } from './task-input-rule.js';

export type TTaskInput = IModel<{
  title: TaskTitle;
  done: boolean;
}>;

export class TaskInput extends model<TTaskInput>() {}
// #endregion custom-rule
