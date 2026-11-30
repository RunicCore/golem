import { model, type IModel } from '@exprtlabs/golem/model';

// #region simple
export type TPoint3D = IModel<{
  x: number;
  y: number;
  z: number;
}>;
export class Point3D extends model<TPoint3D>() {}

export type TObjectSimple = IModel<{
  scale: Point3D;
  position: Point3D;
  rotate: Point3D;
  pivot: Point3D;
}>;
export class ObjectSimple extends model<TObjectSimple>() {}
// #endregion simple

export type TAccount = IModel<{
  id: number;
  code: string;
  created_at: Timestamp;
}>;
export class Account extends model<TAccount>() {}

export type TEnterprise = IModel<{
  id: number;
  account: Account;
  name: string;
  grade: number;
  created_at: Timestamp;
}>;
export class Enterprise extends model<TEnterprise>() {}

export type TChannel = IModel<{
  id: number;
  code: string;
  name: string;
  sequence: number;
  exclusive: boolean;
  priority: number;
  created_at: Timestamp;
}>;
export class Channel extends model<TChannel>() {}

export type TMember = IModel<{
  id: number;
  account: Account;
  enterprise: Enterprise | null;
  emails: string[];
  created_at: Timestamp;
  authorized: boolean;
}>;
export class Member extends model<TMember>() {}

// #region array
export type TTimestamp = IModel<{
  time: number;
  zone: number;
}>;
export class Timestamp extends model<TTimestamp>() {}

export type TEmployee = IModel<{
  id: number;
  name: string;
  age: number;
  grade: number;
  employed_at: Timestamp;
}>;
export class Employee extends model<TEmployee>() {}

export type TDepartment = IModel<{
  id: number;
  code: string;
  sales: number;
  created_at: Timestamp;
  employees: Employee[];
}>;
export class Department extends model<TDepartment>() {}

export type TCompany = IModel<{
  id: number;
  serial: number;
  name: string;
  established_at: Timestamp;
  departments: Department[];
}>;
export class Company extends model<TCompany>() {}

export type TCollection = IModel<{
  data: Company[];
}>;
export class Collection extends model<TCollection>() {}
// #endregion array
