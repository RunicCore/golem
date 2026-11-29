import type { ModelInit } from '@exprtlabs/golem/model';
import type { WireFormat } from '@exprtlabs/golem/serde';
import type { TSnapshot } from './snapshot.model.js';

const fields: TSnapshot = { names: ['north'], pair: ['head'], trailing: ['head', 1, true], required: 'ok', nested: {} };
const initializer: Partial<ModelInit<TSnapshot>> = { names: ['north'], pair: ['head'], trailing: ['head', 1, true], required: 'ok', nested: {} };
const wire: WireFormat<TSnapshot> = { names: ['north'], pair: ['head'], trailing: ['head', 1, true], required: 'ok', nested: {} };
const readonlyNames: readonly string[] = ['south'];
const readonlyPair: readonly [head: string, count?: number] = ['head'];
const readonlyTrailing: readonly [head: string, ...middle: number[], tail: boolean] = ['head', 1, true];
const compatibleInitializer: Partial<ModelInit<TSnapshot>> = { names: readonlyNames, pair: readonlyPair, trailing: readonlyTrailing, required: 'ok', nested: {} };
const explicitUndefined: Partial<ModelInit<TSnapshot>> = { explicitUndefined: ['head', undefined] };
const genericUndefined: Partial<ModelInit<TSnapshot>> = { genericUndefined: [undefined] };
// @ts-expect-error optional tuple slots preserve exact optional semantics
const invalidTuple: Partial<ModelInit<TSnapshot>> = { pair: ['head', undefined] };
// @ts-expect-error instantiated generic optional tuples stay exact
const invalidGeneric: Partial<ModelInit<TSnapshot>> = { generic: [undefined] };
// @ts-expect-error generated field properties stay readonly
fields.names = [];
// @ts-expect-error generated field arrays stay readonly
fields.names.push('mutable');
// @ts-expect-error generated tuple positions stay readonly
fields.pair[0] = 'mutable';
// @ts-expect-error generated rest tuple positions stay readonly
fields.trailing[1] = 2;
// @ts-expect-error initializer arrays stay readonly
initializer.names.push('mutable');
// @ts-expect-error initializer tuple positions stay readonly
initializer.pair[0] = 'mutable';
// @ts-expect-error wire arrays stay readonly
wire.names.push('mutable');
// @ts-expect-error optional values do not accept explicit undefined under exact optional semantics
const invalidOptional: Partial<ModelInit<TSnapshot>> = { names: [], pair: ['head'], trailing: ['head', false], required: 'ok', nested: {}, optional: undefined };

void [fields, initializer, wire, compatibleInitializer, explicitUndefined, genericUndefined, invalidTuple, invalidGeneric, invalidOptional];
