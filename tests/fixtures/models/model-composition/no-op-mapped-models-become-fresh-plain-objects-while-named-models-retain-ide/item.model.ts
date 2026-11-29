
import { model, type IModel } from '@exprtlabs/golem/model';
export type TPlace = IModel<{ borough: string }>;
type Noop<T> = { [K in keyof T]: T[K] };
export type TContainer = IModel<{
  mapped: Noop<TPlace>;
  intact: TPlace;
  plain: { borough: string };
}>;
export class Place extends model<TPlace>() {}
export class Container extends model<TContainer>() {}
