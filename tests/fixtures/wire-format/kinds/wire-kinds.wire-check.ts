import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { TWireKinds, WireKinds } from './wire-kinds.model.js';

export type AliasSame = Assert<Same<WireFormat<TWireKinds>, WireFormat<TWireKinds>>>;
export type ClassSame = Assert<Same<WireFormat<WireKinds>, WireFormat<TWireKinds>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TWireKinds>>>;
export type ClassNotAny = Assert<NotAny<WireFormat<WireKinds>>>;
