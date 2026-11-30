import assert from 'node:assert/strict';
import { requireObjectCodec } from '@exprtlabs/golem/internal/model-runtime';
import './build/__golem__/models/src/node.model.generated.js';
import './build/__golem__/models/src/link.model.generated.js';

const codec = requireObjectCodec(process.argv[2]);
assert.equal(codec.validate({ next: { node: {} } }), true);
assert.equal(codec.validate({ next: { node: { next: 1 } } }), false);
