import {generate, generateWorkspace, openProfile, transaction} from "../dist/core.js";
import {discoverPlan} from "../dist/planning.js";
import {createCodeAtlas, createCodeAtlasClient} from "../dist/sdk.js";
import {resolveProfileDirectory} from "../dist/profile-location.js";

// Seed the persisted shape of a Run created before the workflow contract. This
// is only for fixtures whose subject is recovery, publication or the old wire.
// New-contract fixtures use the ordinary generation entry points directly.
export function seedHistoricalGeneration(db, runId) {
  transaction(db, () => {
    const row = db.prepare(`select t.id,t.input_json from run_tasks t join generation_runs r on t.run_id=r.id
      where t.run_id=? and t.task_key='overview' and t.state in ('QUEUED','PENDING')
      and t.attempt_count=0 and r.state='PLANNING'`).get(runId);
    if (!row) return;
    const marker = db.prepare("delete from runtime_settings where key=?").run("workflow/run/"+runId);
    if (!marker.changes) return;
    const input = JSON.parse(row.input_json);
    delete input.discovery;
    delete input.smallRepository;
    if (!input.sources && !input.settings.template)
      Object.assign(input,discoverPlan(input.root,input.commit,{db,view:input.sourceView}));
    db.prepare("update run_tasks set input_json=? where id=?").run(JSON.stringify(input),row.id);
  });
}

export function historicalGenerate(db,...args) {
  const result = generate(db,...args);
  if (result.state === "PLANNING") seedHistoricalGeneration(db,result.runId);
  return result;
}

export function historicalGenerateWorkspace(db,...args) {
  const result = generateWorkspace(db,...args);
  for (const run of result.runs) if (run.state === "PLANNING") seedHistoricalGeneration(db,run.runId);
  return result;
}

function useHistoricalGeneration(profileDirectory, result) {
  const db = openProfile(profileDirectory ?? resolveProfileDirectory());
  try {
    for (const run of result.runs ?? [result]) if (run.runId) seedHistoricalGeneration(db,run.runId);
  } finally {
    db.close();
  }
  return result;
}

export function historicalCodeAtlas(options) {
  const sdk = createCodeAtlas(options);
  return {...sdk,generate:(...args)=>useHistoricalGeneration(options.profileDirectory,sdk.generate(...args))};
}

export function historicalCodeAtlasClient(options) {
  const sdk = createCodeAtlasClient(options);
  return {...sdk,generate:async (...args)=>useHistoricalGeneration(options.profileDirectory,await sdk.generate(...args))};
}
