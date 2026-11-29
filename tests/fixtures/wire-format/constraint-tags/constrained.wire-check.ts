import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Constrained, TConstrained } from './constrained.model.js';

export type AliasSame = Assert<Same<WireFormat<TConstrained>, WireFormat<TConstrained>>>;
export type ClassSame = Assert<Same<WireFormat<Constrained>, WireFormat<TConstrained>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TConstrained>>>;
