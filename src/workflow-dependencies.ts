import type { DatabaseSync } from "node:sqlite";
import { changes, grep, listFiles } from "./source.js";
import { hash } from "./core.js";
import { trustedSnapshot } from "./snapshot-manifest.js";
import { currentAction } from "./workflow-actions.js";

export type DependencyQuery = {repositoryId:string; action:"list"; offset:number; limit:number; digest:string; complete:boolean}
  | {repositoryId:string;action:"search";query:string;limit:number;digest:string;complete:boolean};

export function searchDependencyDigest(commit:string,lines:string[]) {
  return hash(JSON.stringify(lines.map(line=>line.startsWith(commit+":") ? line.slice(commit.length+1) : line)));
}

type Target = {itemId:string;expectedRevisionId:string;fromSnapshotId:string;reason?:string};
type Pin = {repositoryId:string;commit:string;sourceView?:string};
type Source = Pin & {root:string};

export function keepDependencyDigest(db:DatabaseSync,scope:string,targetSnapshotId:string,_runId:string,target:Target,
  input:{sources?:Source[];root?:string;repositoryId?:string}) {
  if (target.reason==="RELATED_KNOWLEDGE_CHANGED") return;
  const current = currentAction(db,"applicability",target.itemId,
    String(db.prepare("select language from knowledge_revisions where id=?").get(target.expectedRevisionId)?.language));
  const baseline = current?.expectedRevisionId===target.expectedRevisionId ? current.targetSnapshotId : target.fromSnapshotId;
  const before=trustedSnapshot(db,scope,baseline,false);
  const after=trustedSnapshot(db,scope,targetSnapshotId,false);
  const from:Pin[]=before.repositories??[before],to:Pin[]=after.repositories??[after];
  const compare = (x:unknown,y:unknown) => JSON.stringify(x)===JSON.stringify(y);
  if (from.length!==to.length || !compare(before.externalSnapshots??[],after.externalSnapshots??[]) ||
      !compare(before.externalApplicability??{},after.externalApplicability??{}) || !compare(before.template,after.template))
    return;
  const win=db.prepare(`select d.id,d.input_json input,d.claim_epoch epoch
    from knowledge_revisions r join run_tasks v on v.id=json_extract(r.metadata_json,'$.verifier')
    join run_tasks d on d.id=json_extract(v.input_json,'$.draftTask')
    and d.result_hash=json_extract(v.input_json,'$.draftHash')
    where r.id=? and d.state='SUCCEEDED'`).get(target.expectedRevisionId);
  const authored=JSON.parse(String(win?.input??"{}"));
  const queries:DependencyQuery[]=authored.workflowDependencyCapture?.epoch===win?.epoch
    ? authored.workflowDependencyCapture?.queries??[] : [];
  const exact = db.prepare(`select distinct repository_id repositoryId,path,content_hash digest from source_references
    where kind='repository' and ((revision_id=? and role='CITED') or
      (task_id=? and role='READ' and json_extract(locator_json,'$.claimEpoch')=?))
    order by repository_id,path,content_hash`).all(target.expectedRevisionId,win?.id??null,win?.epoch??null);
  const candidates:string[] = authored.sourceCandidates??[];
  for (const pin of from) {
    const next = to.find(r=>r.repositoryId===pin.repositoryId);
    const source = input.sources?.find(r=>r.repositoryId===pin.repositoryId) ??
      (input.repositoryId===pin.repositoryId ? input : undefined);
    if (!next || !source?.root || pin.sourceView!==next.sourceView) return;
    if (pin.commit===next.commit) continue;
    const delta = changes(source.root,pin.commit,next.commit);
    if (!delta.length) continue;
    const scopedQueries = queries.filter(query=>query.repositoryId===pin.repositoryId);
    const scopedExact = exact.filter(ref=>ref.repositoryId===pin.repositoryId);
    if (authored.workflowDependencyCapture?.epoch!==win?.epoch || !win ||
        authored.workflowDependencyCapture.truncated ||
        (!scopedQueries.length && !(candidates.length && scopedExact.length))) return;
    const touched = delta.flatMap(item=>[item.path,...(item.previousPath?[item.previousPath]:[])]);
    if (touched.some(path=>scopedExact.some(ref=>ref.path===path) ||
      candidates.some(dep=>path===dep || dep.endsWith("/") && path.startsWith(dep)))) return;
    for (const query of scopedQueries) {
      if (query.complete!==true) return;
      const access={db,view:next.sourceView};
      const data = query.action==="search"
        ? grep(source.root,next.commit,query.query,access,query.limit+1).split("\n").filter(Boolean)
        : listFiles(source.root,next.commit,access);
      if (data.length > query.limit || (query.action === "list" && query.offset !== 0)) return;
      const digest=query.action==="search" ? searchDependencyDigest(next.commit,data) : hash(JSON.stringify(data));
      if (query.digest!==digest) return;
    }
  }
  return hash(JSON.stringify({baseline,exact,candidates,queries,templates:after.template,external:after.externalApplicability}));
}
