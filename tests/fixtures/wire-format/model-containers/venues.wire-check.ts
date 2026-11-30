import type { WireFormat } from '@exprtlabs/golem/serde';
import type { Assert, NotAny, Same } from './wire-assert.js';
import type { TVenue, TVenues, Venue, Venues } from './venues.model.js';

export type VenueSame = Assert<Same<WireFormat<TVenue>, WireFormat<TVenue>>>;
export type VenueClassSame = Assert<Same<WireFormat<Venue>, WireFormat<TVenue>>>;
export type VenuesSame = Assert<Same<WireFormat<TVenues>, WireFormat<TVenues>>>;
export type VenuesClassSame = Assert<Same<WireFormat<Venues>, WireFormat<TVenues>>>;
export type VenuesNotAny = Assert<NotAny<WireFormat<TVenues>>>;
