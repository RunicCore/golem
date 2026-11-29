import assert from 'node:assert/strict';
import { LibErrorKind } from '@exprtlabs/golem/errors';
import { modelBase, requireObjectCodec } from '@exprtlabs/golem/internal/model-runtime';
import './build/__golem__/models/src/models.model.generated.js';

const paymentId = process.argv[2];
assert.ok(paymentId, 'generated Payment codec ID is required');
const TPaymentBaseModel = modelBase(paymentId);
const codec = requireObjectCodec(paymentId);
const valid = { id: 'payment-1', currency: 'VND', metadata: { source: 'api' }, audit: { source: 'ledger' } };
const payment = codec.fromWireFormat(valid);
assert.equal(Object.getPrototypeOf(payment), Object.prototype);
assert.equal(typeof TPaymentBaseModel, 'function');
assert.deepEqual(codec.toWireFormat(payment), valid);

const rejectsValidation = error => error instanceof Error && error.kind === LibErrorKind.Validation;
assert.throws(() => codec.assert({ ...valid, currency: 'JPY' }), rejectsValidation);
assert.throws(() => codec.assert({ ...valid, metadata: { source: 7 } }), rejectsValidation);
assert.throws(() => codec.assert({ ...valid, audit: { source: 7 } }), rejectsValidation);
assert.throws(() => codec.assert({ ...valid, unexpected: true }), rejectsValidation);
