import { model } from '@exprtlabs/golem/model';
import { registerIModelClass } from '@exprtlabs/golem/internal/model-runtime';

export type TRegistered = { id: string };
export class Registered extends model<TRegistered>() {}
registerIModelClass("TRegistered_44444444", Registered);
