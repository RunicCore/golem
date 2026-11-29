import { model, type IModel } from '@exprtlabs/golem/model';
export type TPoint3D = IModel<{ x: number; y: number; z: number }>;
export type TObjectTypeField = IModel<{ id: string; scale: TPoint3D }>;
export type TObjectClassField = IModel<{ id: string; scale: Point3D }>;
export class Point3D extends model<TPoint3D>() {}
export class ObjectTypeField extends model<TObjectTypeField>() {}
export class ObjectClassField extends model<TObjectClassField>() {}