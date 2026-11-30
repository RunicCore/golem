// #region temporal-fields
import { model, type IModel } from '@exprtlabs/golem/model';
import type { TemporalDuration, TemporalInstant, TemporalPlainDate } from '@exprtlabs/golem/temporal';

export type TSchedule = IModel<{
  startsAt: TemporalInstant;
  day: TemporalPlainDate;
  length: TemporalDuration;
}>;

export class Schedule extends model<TSchedule>() {
  public get endsAt(): Temporal.Instant {
    return this.startsAt.add(this.length);
  }
}
// #endregion temporal-fields
