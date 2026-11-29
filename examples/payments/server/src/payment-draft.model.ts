// #region payment-draft
import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';

export type TPaymentDraft = IModel<{ note: string & MinLength<2> }>;
export class PaymentDraft extends model<TPaymentDraft>() {}
// #endregion payment-draft
