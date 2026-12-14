import assert from 'node:assert/strict';
import test from 'node:test';
import { composeSourceMaps, decodeMappings, encodeMappings, pointDeclarationMap, pointSourceMap, type SourceMapV3 } from '#golem/source-map';

test('composeSourceMaps keeps 1-field unmapped inner segments unmapped and does not interpolate across them', () => {
  // protects: G2.1b 1-field unmapped segments in inner must not borrow prior segments or allow linear interpolation across boundaries
  // inner line 0:
  //   col 0 -> (src 0, line 0, col 0)   [mapped]
  //   col 4 -> unmapped (1-field 'I' = delta +4)
  //   col 8 -> (src 0, line 0, col 8)   [mapped: delta genCol +4 ('I'), src 0 ('A'), line 0 ('A'), srcCol +8 ('Q')]
  const inner: SourceMapV3 = {
    version: 3,
    sources: ['orig.ts'],
    names: [],
    mappings: 'AAAA,I,IAAQ',
  };
  assert.deepEqual(decodeMappings(inner.mappings), [
    [[0, 0, 0, 0], [4], [8, 0, 0, 8]],
  ]);

  // outer line 0 probes:
  //   genCol 0  -> inner (0, 0): at start of mapped run -> maps to (0, 0, 0)
  //   genCol 2  -> inner (0, 2): inside mapped run before unmapped segment -> next.length < 4 so linear=false -> anchors to (0, 0, 0), NOT (0, 0, 2)
  //   genCol 5  -> inner (0, 5): inside unmapped segment [4..8) -> start.length < 4 -> dropped (unmapped)
  //   genCol 10 -> inner (0, 10): after mapped segment at col 8 with no following segment -> linear=true -> (0, 0, 10)
  const outer: SourceMapV3 = {
    version: 3,
    file: 'out.js',
    sources: ['rewritten.ts'],
    names: [],
    mappings: encodeMappings([[
      [0, 0, 0, 0],
      [2, 0, 0, 2],
      [5, 0, 0, 5],
      [10, 0, 0, 10],
    ]]),
  };

  const composed = composeSourceMaps(outer, inner);
  assert.deepEqual(decodeMappings(composed.mappings), [[
    [0, 0, 0, 0],
    [2, 0, 0, 0],
    [5],
    [10, 0, 0, 10],
  ]]);

  // Leading unmapped positions emit no leading 1-field segment, and consecutive unmapped positions collapse to one.
  const outerBoundaries: SourceMapV3 = {
    version: 3,
    sources: ['rewritten.ts'],
    names: [],
    mappings: encodeMappings([[
      [0],
      [1, 0, 0, 5],
      [2, 0, 0, 0],
      [4, 0, 0, 5],
      [6],
      [7, 0, 0, 6],
      [9, 0, 0, 8],
    ]]),
  };
  assert.deepEqual(decodeMappings(composeSourceMaps(outerBoundaries, inner).mappings), [[
    [2, 0, 0, 0],
    [4],
    [9, 0, 0, 8],
  ]]);
});

test('pointSourceMap and pointDeclarationMap reject non-object JSON or non-string mappings', () => {
  // protects: G2.1b parseEmittedMap validates parsed JSON shape before accessing fields
  const identity: SourceMapV3 = {
    version: 3,
    sources: ['a.ts'],
    names: [],
    mappings: 'AAAA',
  };

  for (const invalid of ['null', '[]', '42', '"str"', '{}', '{"version":3,"mappings":123}', '{"version":3,"mappings":null}']) {
    assert.throws(
      () => pointSourceMap(invalid, identity, 'out.js.map'),
      /missing string mappings/,
      `pointSourceMap should reject ${invalid}`,
    );
    assert.throws(
      () => pointDeclarationMap(invalid, identity, 'out.d.ts.map'),
      /missing string mappings/,
      `pointDeclarationMap should reject ${invalid}`,
    );
  }
});
