import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { Inventory, TInventory } from './inventory.model.js';

export type AliasSame = Assert<Same<WireFormat<TInventory>, WireFormat<TInventory>>>;
export type ClassSame = Assert<Same<WireFormat<Inventory>, WireFormat<TInventory>>>;
export type AliasNotAny = Assert<NotAny<WireFormat<TInventory>>>;
