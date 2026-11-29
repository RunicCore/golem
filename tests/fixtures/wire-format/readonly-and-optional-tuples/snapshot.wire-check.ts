import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Snapshot, TSnapshot } from './snapshot.model.js';

export type AliasSame = Assert<Same<WireFormat<TSnapshot>, WireFormat<TSnapshot>>>;
export type ClassSame = Assert<Same<WireFormat<Snapshot>, WireFormat<TSnapshot>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TSnapshot>>>;
