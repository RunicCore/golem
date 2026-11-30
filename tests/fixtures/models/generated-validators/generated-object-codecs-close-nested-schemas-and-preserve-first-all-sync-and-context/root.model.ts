import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';
export type TLeaf = IModel<{ code: string & MinLength<3> }>;
export type TMiddle = IModel<{ child: TLeaf; label: string }>;
export type TRoot = IModel<{ label: string & MinLength<3>; first: TMiddle; second: TMiddle }>;
export class Leaf extends model<TLeaf>() {}
export class Middle extends model<TMiddle>() {}
export class Root extends model<TRoot>() {}