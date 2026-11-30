import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Tuple, TTuple } from './tuple.model.js';

export type AliasSame = Assert<Same<WireFormat<TTuple>, WireFormat<TTuple>>>;
export type ClassSame = Assert<Same<WireFormat<Tuple>, WireFormat<TTuple>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TTuple>>>;
