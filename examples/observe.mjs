// Run from a built source checkout with a repository, profile directory and Run ID.
import { createCodeAtlas } from "@codeatlas/cli/sdk";

const [repository, profileDirectory, runId, action] = process.argv.slice(2);
if (!repository || !profileDirectory || !runId)
  throw Error(
    "Usage: node examples/observe.mjs <repo> <profile-directory> <run-id> [pause|resume]",
  );
if (action && !["pause", "resume"].includes(action))
  throw Error("Unknown control action");
const sdk = createCodeAtlas({
  repository,
  profileDirectory,
  hostExecution: !!action,
});
const signal = new AbortController();
process.once("SIGINT", () => signal.abort());
try {
  if (action) sdk.controlRun(runId, action);
  const initial = sdk.getRunProgress(runId);
  console.log(
    JSON.stringify({ progress: initial, tree: sdk.getRunTree(runId) }),
  );
  if (!["PAUSED", "BLOCKED", "PLANNED"].includes(initial.state)) {
    for await (const event of sdk.subscribeRunEvents(
      runId,
      initial.lastSequence,
      signal.signal,
    )) {
      console.log(JSON.stringify(event));
      if (["run.paused", "run.blocked"].includes(event.type)) break;
    }
  }
} finally {
  sdk.close();
}
