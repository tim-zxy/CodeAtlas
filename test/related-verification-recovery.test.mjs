import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { generate, hash, openProfile } from "../dist/core.js";
import { claim, confirmStopped } from "../dist/tasks.js";
import { control } from "../dist/control.js";
import { event } from "../dist/progress.js";
import { submit } from "../dist/submit.js";
import { taskSource } from "../dist/task-source.js";
import { pathToFileURL } from "node:url";

const locator = "index.js#L1-L1";
const statement = "The configured timeout is ten.";
const verdict = {
  supported:true,
  reason:"Independently checked the configured timeout.",
  findings:[{fact:0,status:"supported",reason:statement+" "+locator}],
  bodyReview:[{start:1,end:1,status:"supported",facts:[0],reason:statement}],
};
function observe(db,task) {
  taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path:"index.js",start:1,limit:1});
}

function fixture(check) {
  const root = mkdtempSync(join(process.cwd(), "local-related-recovery-"));
  let db;
  try {
    const git = (...args) => execFileSync("git", ["-C", root, ...args], {stdio:"pipe"});
    git("init","-q");
    writeFileSync(join(root,"index.js"), "export const timeout = 10;\n");
    git("add","index.js");
    git("-c","user.name=test","-c","user.email=test@localhost","commit","-qm","fixture");
    db = openProfile(join(root,"profile"));
    const run = generate(db,root,"recovery","en-US",{artifacts:["wiki"]});
    const {runId,scopeId,snapshotId}=run;
    const input = JSON.parse(db.prepare("select input_json from run_tasks where run_id=?").get(runId).input_json);
    db.prepare("update run_tasks set state='SUCCEEDED' where run_id=?").run(runId);
    db.prepare("update generation_runs set state='BLOCKED',plan_locked=1,plan_version=1,error_json=json(?) where id=?")
      .run(JSON.stringify({code:"RELATED_PUBLICATION_CHANGED"}),runId);
    for(const key of ["target","peer"]) db.prepare("insert into knowledge_items(id,scope_id,kind,logical_key,created_at) values(?,?,'wiki_page',?,0)").run(key,scopeId,key);
    db.prepare("insert into plan_items(id,run_id,item_id,logical_key,title,kind,plan_json) values('node',?,'target','target','target','page','{}')").run(runId);
    const content={markdown:statement+" "+locator,refs:[{path:"index.js",start:1,end:1,
      quote:"export const timeout = 10;"}],facts:[{text:statement,ref:0}]};
    const serialized=JSON.stringify(content), draftHash=hash(serialized);
    const makeTask=(id,type,state,attempt,binding,out,resultHash,error)=>db.prepare(`
      insert into run_tasks(id,run_id,plan_item_id,item_id,task_key,task_type,language,state,attempt_count,claim_epoch,input_json,output_json,result_hash,error_json,created_at,updated_at)
      values(?,?,'node','target',?,?,'en-US',?,?,?,?,?,?,?,0,0)`)
      .run(id,runId,id,type,state,attempt,attempt,JSON.stringify(binding),out,resultHash,error);
    const source={...input,key:"target",title:"Target",expected:null,bodyReview:true,
      factReview:true,verifySourceReads:true,groundedReview:false,relatedKeys:["peer"]};
    makeTask("draft","Draft","SUCCEEDED",1,source,serialized,draftHash,null);
    makeTask("review","Verification","BLOCKED",3,{...source,draftTask:"draft",draftHash,reviewPeerIds:["peer-1"]},
      null,null,JSON.stringify({code:"RELATED_PUBLICATION_CHANGED"}));
    db.prepare("insert into client_instances(id,agent,session_nonce,capacity_json,task_limit,heartbeat_at,status) values('prior','host','prior','{}',1,0,'online')").run();
    db.prepare("insert into scheduler_leases values('prior-lease','review','prior','agent_task','profile',3,'RELEASED',0,0,1)").run();
    event(db,runId,"task.started","review","node");
    event(db,runId,"task.blocked","review","node",{code:"RELATED_PUBLICATION_CHANGED"});
    function peer(n) {
      const revision="peer-"+n;
      db.prepare("insert or ignore into knowledge_revisions values(?,'peer','en-US',?,'peer','peer','markdown','peer',?,?,?,'generated','VERIFIED','[]','{}',0)")
        .run(revision,n,hash("peer"),snapshotId,runId);
      db.prepare("insert into knowledge_publications values('peer','en-US',?,'CURRENT','NONE','[]',0,0) on conflict(item_id,language) do update set revision_id=excluded.revision_id").run(revision);
    }
    peer(2);
    check({db,runId,peer,root});
  } finally {
    if (db?.isOpen) db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:90});
  }
}

test("an exhausted historical related review gets one fresh claim against the current peers",()=>fixture(({db,runId,peer})=>{
  assert.equal(control(db,runId,"resume").state,"RUNNING");
  assert.equal(db.prepare("select attempt_count n from run_tasks where id='review'").get().n,3);
  peer(3);
  const extra=claim(db,runId,"fresh",1,"target");
  assert.equal(extra.claimEpoch,4);
  assert.deepEqual(extra.input.relatedKnowledge.map(p=>p.revisionId),["peer-3"]);
  assert.equal(extra.input.relatedKnowledge[0].body,"peer");
  assert.equal(extra.input.relatedKnowledge[0].bodyHash,hash("peer"));
  db.prepare("delete from source_references where task_id=? and role='READ'").run(extra.taskId);
  assert.throws(()=>submit(db,extra.taskId,extra.leaseId,extra.claimEpoch,verdict),/REVIEW_SOURCE_NOT_READ/);
  observe(db,extra);
  assert.throws(()=>submit(db,extra.taskId,extra.leaseId,extra.claimEpoch,
    verdict),/RELATED_REVIEW_COMPARISON_REQUIRED/);
  assert.equal(db.prepare("select count(*) n from scheduler_leases where task_id='review' and state='RELEASED'").get().n,1);
  assert.equal(submit(db,extra.taskId,extra.leaseId,extra.claimEpoch,
    {...verdict,reason:"Compared peer-3 and confirmed the current peer does not contradict this fixed fact."}).accepted,true);
  assert.equal(db.prepare("select r.verification from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id where p.item_id='target'").get().verification,"VERIFIED");
}));

test("a grant cannot be claimed after related heads return to the observed set",()=>fixture(({db,runId,peer})=>{
  control(db,runId,"resume");
  peer(1);
  assert.ok(!claim(db,runId,"fresh",1,"target").leaseId);
  assert.equal(db.prepare("select attempt_count n from run_tasks where id='review'").get().n,3);
  peer(2);
  assert.throws(()=>control(db,runId,"resume"),/RETRIES_EXHAUSTED/);
}));

test("only exhausted direct related contention grants automatically and a second conflict stops",()=>fixture(({db,runId,peer})=>{
  const setReview=db.prepare("update run_tasks set state='QUEUED',attempt_count=?,claim_epoch=?,error_json=null where id='review'");
  db.prepare("update generation_runs set state='RUNNING',error_json=null where id=?").run(runId);
  setReview.run(1,3);
  const take=()=>claim(db,runId,"fresh",1,"target");
  const finish=(task)=>{observe(db,task);return submit(db,task.taskId,task.leaseId,task.claimEpoch,verdict);};
  const normal=take();
  peer(3);
  assert.deepEqual(finish(normal),{accepted:false,requeued:true,error:"RELATED_PUBLICATION_CHANGED"});
  assert.equal(db.prepare("select count(*) n from runtime_settings where key like 'related-review-recovery/%'").get().n,0);
  const last=take();
  peer(4);
  observe(db,last);
  assert.throws(()=>submit(db,last.taskId,last.leaseId,last.claimEpoch,{...verdict,groupReview:{}}),/UNEXPECTED_GROUP_REVIEW/);
  assert.deepEqual(finish(last),{accepted:false,requeued:true,error:"RELATED_PUBLICATION_CHANGED"});
  const extra=take();
  assert.equal(extra.claimEpoch,last.claimEpoch+1);
  peer(5);
  assert.equal(finish(extra).requeued,false);
  assert.throws(()=>control(db,runId,"resume"),/RETRIES_EXHAUSTED/);
  assert.equal(db.prepare("select count(*) n from runtime_settings where key like 'related-review-recovery/%'").get().n,1);
}));

test("the historical path leaves other blockers, changed heads and unrelated events unchanged",()=>fixture(({db,runId})=>{
  db.exec("savepoint protection");
  db.prepare("update run_tasks set input_json=json_set(input_json,'$.expected','missing-head') where id='review'").run();
  assert.throws(()=>control(db,runId,"resume"),/RETRIES_EXHAUSTED/);
  db.exec("rollback to protection; release protection");
  db.exec("savepoint witness");
  event(db,runId,"task.started","review","node");
  assert.throws(()=>control(db,runId,"resume"),/RETRIES_EXHAUSTED/);
  db.exec("rollback to witness; release witness");
  db.prepare("update run_tasks set state='BLOCKED' where run_id=? and task_type='ProjectUnderstanding'").run(runId);
  assert.throws(()=>control(db,runId,"resume"),/RETRIES_EXHAUSTED/);
  assert.equal(db.prepare("select count(*) n from runtime_settings where key like 'related-review-recovery/%'").get().n,0);
}));

test("the one grant is fenced by both the original binding and outstanding model occupancy",()=>fixture(({db,runId})=>{
  control(db,runId,"resume");
  db.exec("savepoint changed_binding");
  db.prepare("update run_tasks set input_json=json_set(input_json,'$.title','other title') where id='review'").run();
  assert.ok(!claim(db,runId,"fresh",1,"target").leaseId);
  db.exec("rollback to changed_binding; release changed_binding");
  db.prepare("insert into scheduler_leases values('model-inflight','review','prior','model_request','profile',3,'ACTIVE',0,0,?)").run(Date.now()+60000);
  assert.ok(!claim(db,runId,"fresh",1,"target").leaseId);
  assert.equal(db.prepare("select state from scheduler_leases where id='model-inflight'").get().state,"ACTIVE");
  assert.equal(db.prepare("select attempt_count n from run_tasks where id='review'").get().n,3);
}));

test("a qualifying automatic grant honors pause and a cancelled queued grant is closed",()=>fixture(({db,runId,peer})=>{
  db.prepare("update generation_runs set state='RUNNING',error_json=null where id=?").run(runId);
  db.prepare("update run_tasks set state='QUEUED',attempt_count=2,error_json=null where id='review'").run();
  const last=claim(db,runId,"author-independent",1,"target");
  assert.equal(control(db,runId,"pause").state,"PAUSING");
  peer(3);
  observe(db,last);
  assert.equal(submit(db,last.taskId,last.leaseId,last.claimEpoch,verdict).requeued,true);
  assert.equal(db.prepare("select state from generation_runs where id=?").get(runId).state,"PAUSED");
  const state=()=>db.prepare("select json_extract(value_json,'$.state') state from runtime_settings where key like 'related-review-recovery/%'").get().state;
  assert.equal(state(),"queued");
  assert.equal(control(db,runId,"cancel").state,"CANCELLED");
  assert.equal(state(),"closed");
}));

const oldDistribution=process.env.CODEATLAS_RECOVERY_OLD_DIST;
test("controlled rollback requires both a settled grant and a released lease",
  {skip:!oldDistribution},async()=>{
    const {claim:claimWithOldBuild}=await import(pathToFileURL(join(oldDistribution,"tasks.js")));
    const {generate:oldGenerate,openProfile:oldOpen}=await import(pathToFileURL(join(oldDistribution,"core.js")));
    for (const dispatch of [false,true]) fixture(({db,runId,root})=>{
      const rollbackSafe=()=>!db.prepare(`select 1 from run_tasks t
        join runtime_settings s on s.key='related-review-recovery/'||t.run_id||'/'||t.id
        where t.run_id=? and (
          json_extract(s.value_json,'$.state')='queued' or exists(
            select 1 from scheduler_leases l where l.task_id=t.id and l.state in ('ACTIVE','ORPHANED')
              and l.claim_epoch=json_extract(s.value_json,'$.claimedEpoch')))`).get(runId);
      control(db,runId,"resume");
      assert.equal(rollbackSafe(),false);
      if (dispatch) {
        const extra=claim(db,runId,"new",1,"target");
        assert.equal(extra.claimEpoch,4);
        assert.equal(rollbackSafe(),false);
        confirmStopped(db,extra.taskId,extra.leaseId,extra.claimEpoch,"HOST_STOPPED");
      } else {
        control(db,runId,"cancel");
      }
      assert.equal(rollbackSafe(),true);
      db.close();
      const legacy=oldOpen(join(root,"profile"));
      try {
        const another=oldGenerate(legacy,root,"ordinary-after-rollback","en-US",{artifacts:["wiki"]});
        assert.equal(claimWithOldBuild(legacy,another.runId,"old").claimEpoch,1);
        assert.equal(legacy.prepare("select attempt_count n from run_tasks where id='review'").get().n,dispatch?4:3);
        assert.equal(legacy.prepare("select revision_id from knowledge_publications where item_id='peer'").get().revision_id,"peer-2");
        assert.equal(legacy.prepare("select count(*) n from runtime_settings where key like 'related-review-recovery/%'").get().n,1);
      } finally { legacy.close(); }
    });
  });
