import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Address, Customer, Node, TAddress, TCustomer, TNode } from './customer.model.js';

export type AddressSame = Assert<Same<WireFormat<TAddress>, WireFormat<TAddress>>>;
export type AddressClassSame = Assert<Same<WireFormat<Address>, WireFormat<TAddress>>>;
export type CustomerSame = Assert<Same<WireFormat<TCustomer>, WireFormat<TCustomer>>>;
export type CustomerClassSame = Assert<Same<WireFormat<Customer>, WireFormat<TCustomer>>>;
export type NodeSame = Assert<Same<WireFormat<TNode>, WireFormat<TNode>>>;
export type NodeClassSame = Assert<Same<WireFormat<Node>, WireFormat<TNode>>>;
export type CustomerNotAny = Assert<NotAny<WireFormat<TCustomer>>>;
