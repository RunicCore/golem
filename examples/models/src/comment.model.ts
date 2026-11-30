// #region object-and-model
import { model, type IModel, type IObject } from '@exprtlabs/golem/model';

export type TComment = IObject<{ text: string }>;
export type TThread = IModel<{ comments: TComment[] }>;
export class Thread extends model<TThread>() {}
// #endregion object-and-model
