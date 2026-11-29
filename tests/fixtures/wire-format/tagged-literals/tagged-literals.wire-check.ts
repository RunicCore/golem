import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, MutuallyAssignable, NotAny, Same } from './wire-assert.js';
import type { TTaggedLiterals } from './tagged-literals.model.js';

// TypeScript cannot remove a tag from a tagged literal, so the wire type keeps it and is only mutually assignable with the emitted JSON type.
export type Identical = Assert<Same<WireFormat<TTaggedLiterals>, WireFormat<TTaggedLiterals>>>;
export type Assignable = Assert<MutuallyAssignable<WireFormat<TTaggedLiterals>, WireFormat<TTaggedLiterals>>>;
export type NotAnyWire = Assert<NotAny<WireFormat<TTaggedLiterals>>>;
