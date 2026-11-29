import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { All, Place, TAll, TPlace } from './parts.model.js';

export type PlaceSame = Assert<Same<WireFormat<TPlace>, WireFormat<TPlace>>>;
export type PlaceClassSame = Assert<Same<WireFormat<Place>, WireFormat<TPlace>>>;
export type AllSame = Assert<Same<WireFormat<TAll>, WireFormat<TAll>>>;
export type AllClassSame = Assert<Same<WireFormat<All>, WireFormat<TAll>>>;
export type PlaceNotAny = Assert<NotAny<WireFormat<TPlace>>>;
export type AllNotAny = Assert<NotAny<WireFormat<TAll>>>;
