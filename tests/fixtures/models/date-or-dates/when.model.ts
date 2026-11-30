import { model, type IModel } from '@exprtlabs/golem/model';
export type TWhen = IModel<{ at: Date | Date[]; from: Date | string[]; maybe?: Date | Date[] | null }>;
export class When extends model<TWhen>() {}
