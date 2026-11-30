
import { model, type IModel } from '@exprtlabs/golem/model';
export type TAlpha = IModel<{ value: string }>;
export type TBeta = IModel<{ value: string }>;
export type TContainer = IModel<{
  alpha: TAlpha;
  beta: TBeta;
  plain: { value: string };
}>;
export class Alpha extends model<TAlpha>() {}
export class Beta extends model<TBeta>() {}
export class Container extends model<TContainer>() {}
