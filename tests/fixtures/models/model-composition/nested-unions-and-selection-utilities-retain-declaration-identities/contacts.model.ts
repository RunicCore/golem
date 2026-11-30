
import { model, type IModel } from '@exprtlabs/golem/model';
import type { Discriminator } from '@exprtlabs/golem/tags';
export type TEmail = IModel<{ kind: 'email'; address: string }>;
export type TPhone = IModel<{ kind: 'phone'; number: string }>;
type Contact = TEmail | TPhone;
export type TContactBook = IModel<{
 contact: Contact & Discriminator<'kind'>;
 selected: Extract<Contact, {kind:'email'}>;
 excluded: Exclude<Contact, {kind:'phone'}>;
}>;
export class Email extends model<TEmail>() {}
export class Phone extends model<TPhone>() {}
export class ContactBook extends model<TContactBook>() {}
