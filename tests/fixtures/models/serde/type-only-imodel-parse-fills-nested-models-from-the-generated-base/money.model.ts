import { model, type IModel } from '@exprtlabs/golem/model';
export type TIsolatedPoint = IModel<{ x: number; y: number; z: number }>;
export type TObjectClassField = IModel<{ id: string; scale: IsolatedPoint }>;
export class IsolatedPoint extends model<TIsolatedPoint>() {}
export class ObjectClassField extends model<TObjectClassField>() {}