import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
import type { MinLength, Discriminator } from '@exprtlabs/golem/tags';

export type TAddress = IModel<{ id: string; city: string & MinLength<2>; country?: string }>;
export type TEmail = IObject<{ kind: 'email'; address: string }>;
export type TPhone = IObject<{ kind: 'phone'; number: string }>;
type Contact = TEmail | TPhone;

export type TCustomer = IModel<{
  address: TAddress;
  omitted: Omit<TAddress, 'id'>;
  projected: Partial<Pick<TAddress, 'city' | 'country'>>;
  readonlyAddress: Readonly<TAddress>;
  inline: { street: string; since: Date };
  previous: TAddress[];
  contact: Contact & Discriminator<'kind'>;
  selected: Extract<Contact, { kind: 'email' }>;
}>;
export type TNode = IModel<{ label: string; children: TNode[] }>;

export class Address extends model<TAddress>() {}
export class Customer extends model<TCustomer>() {}
export class Node extends model<TNode>() {}
