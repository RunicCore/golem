import { model, type IModel } from '@exprtlabs/golem/model';
import type { MinLength } from '@exprtlabs/golem/tags';

export type TEmployee = IModel<{ name: string & MinLength<1>; age: number }>;
export type TDepartment = IModel<{ title: string; head?: TEmployee; employees: TEmployee[] }>;
export class Employee extends model<TEmployee>() {}
export class Department extends model<TDepartment>() {}
