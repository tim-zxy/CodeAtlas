import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const hash = text => createHash('sha256').update(text).digest('hex');
const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 1;
const readBinding = ['taskId', 'leaseId', 'epoch', 'snapshotId'];
const sourceBinding = ['repositoryId', 'commit', 'path'];

function isRange(value) {
  return value && sourceBinding.every(key => nonblank(value[key])) &&
    (value.sourceView == null || nonblank(value.sourceView)) &&
    integer(value.start) && integer(value.end) && value.start <= value.end;
}

function matchesBinding(receipt, binding) {
  return receipt?.action === 'read' && receipt.status === 'completed' &&
    readBinding.every(key => receipt[key] === binding[key]);
}

function containsRange(reads, target) {
  let through = target.start - 1;
  for (const read of reads) {
    if (!sourceBinding.every(key => read[key] === target[key]) ||
        (read.sourceView ?? null) !== (target.sourceView ?? null)) continue;
    if (read.start > through + 1) break;
    through = Math.max(through, read.end);
    if (through >= target.end) return true;
  }
  return false;
}

function supportsObservation(arm, reads) {
  return arm && nonblank(arm.condition) && nonblank(arm.result) &&
    Array.isArray(arm.evidence) && arm.evidence.length > 0 &&
    arm.evidence.every(target => isRange(target) && containsRange(reads, target));
}

function isolatesVariable(baseline, boundary, variable) {
  if (!baseline || !boundary || Array.isArray(baseline) || Array.isArray(boundary) ||
      typeof baseline !== 'object' || typeof boundary !== 'object' ||
      !Object.hasOwn(baseline, variable) || Object.keys(baseline).length !== Object.keys(boundary).length) return false;
  const scalar = value => value === null || ['boolean','string'].includes(typeof value) || Number.isFinite(value);
  return Object.entries(baseline).every(([key,value]) =>
    Object.hasOwn(boundary,key) && scalar(value) && scalar(boundary[key]) &&
    (key === variable ? !Object.is(value,boundary[key]) : Object.is(value,boundary[key])));
}

function missingOccurrences(markdown, excerpts, offsets) {
  const missing = new Set();
  for (const excerpt of excerpts) {
    for (let from = markdown.indexOf(excerpt); from !== -1; from = markdown.indexOf(excerpt,from+1)) {
      if (!offsets.has(from)) missing.add(from);
    }
  }
  return [...missing].sort((a,b) => a-b);
}

/** Checks binding and delivered ranges only. This tool cannot decide semantic correctness. */
export function inspectObservations(markdown, input) {
  if (typeof markdown !== 'string' || !input || typeof input !== 'object' || Array.isArray(input))
    throw Error('Expected frozen Markdown and an observation record');
  const { binding, receipts, observations } = input;
  if (!readBinding.every(key => key === 'epoch' ? integer(binding?.[key]) : nonblank(binding?.[key])) ||
      binding?.draftHash !== hash(markdown)) throw Error('Draft or Verification binding differs');
  if (!Array.isArray(receipts) || !Array.isArray(observations) || !observations.length)
    throw Error('Expected receipts and at least one observation');

  const reads = receipts.filter(receipt => matchesBinding(receipt, binding)).map(receipt => receipt.result)
    .filter(read => isRange(read) && typeof read.content === 'string' &&
      read.content.split('\n').length === read.end - read.start + 1 && hash(read.content) === read.contentHash)
    .sort((a, b) => a.start - b.start);

  const entries = observations.map((observation, index) => {
    if (!observation || !nonblank(observation.phase) || !nonblank(observation.variable) ||
        !Array.isArray(observation.targets) || !observation.targets.length)
      throw Error(`Missing observation target, phase or variable at record ${index + 1}`);
    const offsets = new Set();
    for (const target of observation.targets) {
      if (!target || !Number.isSafeInteger(target.offset) || target.offset < 0 || offsets.has(target.offset) ||
          !nonblank(target.excerpt) || markdown.slice(target.offset, target.offset + target.excerpt.length) !== target.excerpt)
        throw Error(`Observation target differs from the frozen draft at record ${index + 1}`);
      offsets.add(target.offset);
    }
    const { baseline, boundary } = observation;
    const gaps = [];
    if (!supportsObservation(baseline, reads)) gaps.push('baseline');
    if (!supportsObservation(boundary, reads)) gaps.push('boundary');
    if (baseline?.phase !== observation.phase || boundary?.phase !== observation.phase) gaps.push('same-phase-unbound');
    if (!isolatesVariable(baseline?.state,boundary?.state,observation.variable)) gaps.push('single-factor-unbound');
    if (nonblank(baseline?.condition) && nonblank(boundary?.condition) &&
        baseline.condition.trim() === boundary.condition.trim()) gaps.push('condition-not-varied');
    const missing = missingOccurrences(markdown,new Set(observation.targets.map(target=>target.excerpt)),offsets);
    if (missing.length) gaps.push('unbound-repeat');
    return { record:index + 1, status:gaps.length ? 'unresolved' : 'bound', targets:[...offsets],
      ...(missing.length ? { missingOccurrences:missing } : {}), gaps };
  });
  return { draftHash:binding.draftHash, deliveredReads:reads.length, entries };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [markdownPath, observationsPath] = process.argv.slice(2);
    if (!markdownPath || !observationsPath || process.argv.length !== 4)
      throw Error('Usage: node scripts/g3-observations.mjs <frozen.md> <observations.json>');
    const markdown = readFileSync(markdownPath, 'utf8');
    const input = JSON.parse(readFileSync(observationsPath, 'utf8').replace(/^\uFEFF/, ''));
    console.log(JSON.stringify(inspectObservations(markdown, input), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
