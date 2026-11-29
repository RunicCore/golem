import { model, type IModel } from '@exprtlabs/golem/model';
import type { TChild } from './child.model.js';
export type TItem = IModel<{ id: number; label: string; child: TChild }>;
export class Item extends model<TItem>() {}
export const setterCalls = { count: 0 };
/** A subclass whose prototype holds an accessor for a plain field (id) and one for a field the constructor converts (child). */
export class Guarded extends model<TItem>() {}
for (const field of ['id', 'child']) {
  Object.defineProperty(Guarded.prototype, field, {
    configurable: true,
    get(): unknown { return undefined; },
    set(_value: unknown): void { setterCalls.count += 1; },
  });
}
/** A subclass with no accessor until a test adds one after its first construction. */
export class Late extends model<TItem>() {}
