import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepare } from '../scripts/benchmark/project.js';
import { DEFAULT_SETTINGS, verifyAdapter } from '../scripts/benchmark/run.js';
import { buildBenchmarkSiteProjection } from '../scripts/benchmark/site-projection.js';

const workspaceRoot = path.resolve(import.meta.dirname, '../..');

// protects: R-30 a corrupt results file stops the docs build before the page shows "NaN B"
test('the docs build stops on a results file whose payload size NaN left as null', () => {
  // The fixture is otherwise valid; its only fault is `"bytes": null`, which is how JSON.stringify writes NaN.
  const workspace = path.resolve(workspaceRoot, 'tests/fixtures/benchmark-results-nan-size');
  assert.throws(() => buildBenchmarkSiteProjection(workspace), /scripts\/benchmark\/results\.json is not a valid results file\. Run npm run bench to replace it\./);
});

test('buildBenchmarkSiteProjection includes Golem package version and control spread in measured', () => {
  const projection = buildBenchmarkSiteProjection(workspaceRoot);
  assert.match(projection.measured, /Golem \d+\.\d+\.\d+/);
  assert.match(projection.measured, /spread \d+\.\d+%/);
});

test('benchmark fixtures build cleanly with golem build + ttsc and verify golem-object and golem-validated on simple', () => {
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'golem-bench-guard-'));
  try {
    const validating = prepare(tmpDir, 'validating');
    const projects = { plain: validating, validating };
    const simpleOnly = new Set(['simple'] as const);
    verifyAdapter('golem-object', projects, DEFAULT_SETTINGS, simpleOnly);
    verifyAdapter('golem-validated', projects, DEFAULT_SETTINGS, simpleOnly);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
