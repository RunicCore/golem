// #region builtin-tags
import { model, type IModel } from '@exprtlabs/golem/model';
import type { MaxLength, MinLength } from '@exprtlabs/golem/tags';
import { validateInstance } from '@exprtlabs/golem/validation';

type TaggedTitle = string & MinLength<3> & MaxLength<80>;

export type TTaggedTask = IModel<{
  title: TaggedTitle;
  done: boolean;
}>;

export class TaggedTask extends model<TTaggedTask>() {}

export async function validateTaskTitles(): Promise<[boolean, boolean, boolean]> {
  const short = new TaggedTask({ title: 'x', done: false });
  const longEnough = new TaggedTask({ title: 'release', done: false });
  const tooLong = new TaggedTask({ title: 'x'.repeat(81), done: false });
  // -> [false, true, false]
  return [
    (await validateInstance(short)).length === 0,
    (await validateInstance(longEnough)).length === 0,
    (await validateInstance(tooLong)).length === 0,
  ];
}
// #endregion builtin-tags
