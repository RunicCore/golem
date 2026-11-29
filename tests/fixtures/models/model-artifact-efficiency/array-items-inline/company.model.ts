import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';

export type TEmployee = IModel<{ name: string & MinLength<1>; age: number }>;
export type TDepartment = IModel<{ title: string; head?: TEmployee; employees: TEmployee[] }>;
export type TCompany = IModel<{ departments: TDepartment[]; hq?: TDepartment }>;
export type TNode = IModel<{ label: string; children: TNode[] }>;
export class Company extends model<TCompany>() {}
export class Node extends model<TNode>() {}
