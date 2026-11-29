import { model, type IModel } from '@exprtlabs/golem/model';
import type { TSerde } from '@exprtlabs/golem/tags';
import { decodeBytes, encodeBytes } from './codecs.js';

type Bytes = Uint8Array & TSerde<typeof encodeBytes, typeof decodeBytes>;

export type TVenue = IModel<{ town: string }>;
export type TVenues = IModel<{
  dictionary: Record<string, TVenue>;
  tuple: [first: TVenue, ...rest: TVenue[]];
  choice: 'none' | TVenue | null;
  mixed: 'x' | 1 | null | boolean;
  chunks: Bytes[];
}>;

export class Venue extends model<TVenue>() {}
export class Venues extends model<TVenues>() {}
