import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Checkout, TCheckout } from './checkout.model.js';
import type { Money } from './sdk/index.js';

export type AliasSame = Assert<Same<WireFormat<TCheckout>, WireFormat<TCheckout>>>;
export type ClassSame = Assert<Same<WireFormat<Checkout>, WireFormat<TCheckout>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TCheckout>>>;
export type SdkTypeSame = Assert<Same<WireFormat<Money>, Money>>;
