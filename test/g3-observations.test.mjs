import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inspectObservations } from '../scripts/g3-observations.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const markdown = '# Command\n\nRun once. 运行一次。\n\n## Summary\n\nRun once. 运行一次。\n';
const excerpt = 'Run once. 运行一次。';
const binding = {
  taskId:'verify', leaseId:'current', epoch:3, snapshotId:'snapshot', draftHash:digest(markdown),
};
const range = {
  repositoryId:'repo', commit:'fixed', path:'src/example.js', sourceView:'view', start:10,end:13,
};
function receipt(start, end, extra = {}, result = {}) {
  const content = Array.from({length:end-start+1},(_,index)=>`line ${start+index}`).join('\n');
  return { ...binding, action:'read', status:'completed', ...extra,
    result:{...range,start,end,content,contentHash:digest(content),...result} };
}

function input(receipts) {
  return { binding, receipts, observations:[{
    phase:'Recorded constructor argument', variable:'Flag',
    targets:[{ excerpt, offset:markdown.indexOf(excerpt) }, { excerpt, offset:markdown.lastIndexOf(excerpt) }],
    baseline:{ phase:'Recorded constructor argument',state:{Flag:null,size:0},condition:'Flag absent',result:'false',evidence:[range] },
    boundary:{ phase:'Recorded constructor argument',state:{Flag:false,size:0},condition:'Flag present',result:'false',evidence:[range] },
  }]};
}

test('binds repeated assertions, adjacent observed reads and equal observable outcomes', () => {
  const result=inspectObservations(markdown,input([receipt(12,14),receipt(9,11)]));
  assert.equal(result.deliveredReads,2);
  assert.deepEqual(result.entries,[{record:1,status:'bound',targets:[markdown.indexOf(excerpt),markdown.lastIndexOf(excerpt)],gaps:[]}]);
});

test('ignores requested, stale, unauthorized-view, other-file and altered-content windows', () => {
  const candidate=input([
    receipt(10,10),receipt(12,13),receipt(11,11,{epoch:2}),receipt(11,11,{action:'grep'}),
    receipt(11,11,{status:'error'}),receipt(11,11,{snapshotId:'other'}),receipt(11,11,{leaseId:'other'}),
    receipt(11,11,{}, {path:'src/other.js'}),receipt(11,11,{}, {sourceView:null}),
    receipt(11,11,{}, {commit:'different'}),receipt(11,11,{}, {content:'changed'}),
  ]);
  candidate.observations[0].boundary.evidence=[{...range,start:12,end:13}];
  assert.deepEqual(inspectObservations(markdown,candidate).entries[0].gaps,['baseline']);
});

test('reports unresolved and refuses stale drafts and guessed duplicate offsets', () => {
  const candidate=input([receipt(10,13)]);
  candidate.observations[0].boundary.condition='Flag absent';
  assert.deepEqual(inspectObservations(markdown,candidate).entries[0].gaps,['condition-not-varied']);
  assert.throws(()=>inspectObservations(markdown+'\n',candidate),/binding differs/);
  candidate.observations[0].targets[1].offset=markdown.indexOf(excerpt);
  assert.throws(()=>inspectObservations(markdown,candidate),/target differs/);
  candidate.observations[0].targets.pop();
  candidate.observations[0].boundary={condition:'Flag present'};
  const result=inspectObservations(markdown,candidate).entries[0];
  assert.deepEqual(result.gaps,['boundary','same-phase-unbound','single-factor-unbound','unbound-repeat']);
  assert.deepEqual(result.missingOccurrences,[markdown.lastIndexOf(excerpt)]);
});

test('reports different execution phases, multiple changed factors and missing state', () => {
  const candidate=input([receipt(10,13)]);
  const { boundary }=candidate.observations[0];
  boundary.phase='Before dispatch';
  boundary.state.size=1;
  assert.deepEqual(inspectObservations(markdown,candidate).entries[0].gaps,['same-phase-unbound','single-factor-unbound']);
  boundary.phase=candidate.observations[0].phase;
  delete boundary.state.Flag;
  assert.deepEqual(inspectObservations(markdown,candidate).entries[0].gaps,['single-factor-unbound']);
});
