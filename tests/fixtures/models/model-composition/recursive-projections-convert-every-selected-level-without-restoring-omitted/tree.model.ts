
import { model, type IModel } from '@exprtlabs/golem/model';
export type TBranch = IModel<{ id: string; label: string; children?: Projected[] }>;
type Projected = Omit<TBranch, 'id'>;
export type TTree = IModel<{ branch: Projected }>;
export class Tree extends model<TTree>() {}
export class Branch extends model<TBranch>() {}
