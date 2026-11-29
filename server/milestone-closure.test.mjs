import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, basename } from 'node:path';
import test from 'node:test';
import { evaluateClosure } from './milestone-closure.mjs';

test('closure needs a named reviewer independent of the owner and every author', async () => {
  const path = basename(import.meta.filename);
  const sha256 = createHash('sha256').update(await readFile(import.meta.filename)).digest('hex');
  const record = {revision:'tested-revision',owner:'board:owner',implementationAuthors:['agent:author'],
    blockers:[],evidence:Object.fromEntries(['implementation','tests','independentReview','documentation','implementationDiff']
      .map(key=>[key,{path,sha256,revision:'tested-revision',status:'pass',reviewer:'agent:checker'}]))};
  const evaluate = () => evaluateClosure(record,dirname(import.meta.filename));
  assert.equal((await evaluate()).eligible,true);
  for (const reviewer of [' AGENT:AUTHOR ','board:OWNER','  \t\n']) {
    record.evidence.independentReview.reviewer = reviewer;
    assert.deepEqual((await evaluate()).blockers,['Missing or invalid evidence: independentReview']);
  }
  record.evidence.independentReview.reviewer = 'agent:checker';
  record.implementationAuthors = [];
  assert.equal((await evaluate()).eligible,false);
});
