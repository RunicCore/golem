import { model } from '@exprtlabs/golem/model';
import type { TPayment } from './payment.model.js';
export abstract class PaymentDomainBase extends model<TPayment>() {}
