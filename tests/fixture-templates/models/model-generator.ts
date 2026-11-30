import { identifier, tsSource, type SourceFragment } from '../../source-template.js';

export function accountModelWithField({ field }: { readonly field: 'done' | 'complete' }): SourceFragment {
  const fieldName = identifier(field);
  return tsSource`import { model, type IModel } from '@exprtlabs/golem/model';
export type TAccount = IModel<{ id: string; ${fieldName}: boolean }>;
export class Account extends model<TAccount>() {
  public readsField(): boolean { return this.${fieldName}; }
}`;
}

export function accountModelWithMissingImport({ field }: { readonly field: 'done' | 'complete' }): SourceFragment {
  const model = accountModelWithField({ field });
  return tsSource`${model}
import { Missing } from './unrelated-missing-module.js';
export const missing = Missing;`;
}
