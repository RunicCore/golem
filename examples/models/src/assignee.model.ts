// #region nested-and-derived
import { model, type IModel } from '@exprtlabs/golem/model';
import { fromWireFormat } from '@exprtlabs/golem/serde';

export type TPlace = IModel<{
  id: string;
  city: string;
  country: string;
}>;
export class Place extends model<TPlace>() {}

export type TAssignee = IModel<{
  office: Place;
  site: Omit<TPlace, 'id'>;
  draft: Partial<Pick<TPlace, 'city' | 'country'>>;
}>;
export class Assignee extends model<TAssignee>() {}

export function loadAssignee(): Assignee {
  // -> an Assignee: office is a Place, and site is a plain object
  return fromWireFormat<Assignee>({
    office: { id: 'place-1', city: 'Hanoi', country: 'VN' },
    site: { city: 'Da Nang', country: 'VN' },
    draft: { city: 'Hue' },
  });
}
// #endregion nested-and-derived
