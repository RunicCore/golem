import { model, type IModel, type IObject } from '@exprtlabs/golem/model';
export type TSlot = IObject<{ at: Date }>;
export type TSlots = IObject<{ main: TSlot; [key: string]: TSlot }>;
export type TBoard = IModel<{ slots: Omit<TSlots, 'main'> }>;
export class Board extends model<TBoard>() {}
