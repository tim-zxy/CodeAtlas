import {repairFailed} from "../dist/repair.js";
import {startTemplateUpdate} from "../dist/template.js";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {protocolRepository} from "./protocol-repository.mjs";
import { historicalCodeAtlas as createCodeAtlas, historicalCodeAtlasClient as createCodeAtlasClient } from "./historical-generation.mjs";
import { exportKnowledge } from "../dist/export.js";
import { getRunTree, previewNode, progress } from "../dist/progress.js";
import { cleanupProfile } from "../dist/cleanup.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  renameSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { openProfile, hash } from "../dist/core.js";
import { historicalGenerate as generate, historicalGenerateWorkspace as generateWorkspace } from "./historical-generation.mjs";
import {
  importLocal,
  searchSources,
  listSources,
  sourceImpact,
  analyzeSource,
  removeSource,
  objectPath,
  put,
} from "../dist/library.js";
import { backupProfile, restoreProfile } from "../dist/storage.js";
test("managed source versions retain originals, isolate scopes, restore CAS and reject stale replacement", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const profile = join(tmp, "profile"),
    copy = join(tmp, "restored");
  const db = openProfile(profile);
  try {
    const scope = generate(db, process.cwd(), "setup").scopeId;
    const file = join(tmp, "spec.md");
    writeFileSync(file, "# Example\nversion one\n");
    const first = importLocal(db, profile, scope, file);
    const duplicate = importLocal(db, profile, scope, file);
    assert.notEqual(first.sourceId, duplicate.sourceId);
    assert.equal(first.hash, duplicate.hash);
    const renamed = join(tmp, "replacement.txt");
    renameSync(file, renamed);
    writeFileSync(renamed, "version two\n");
    const second = importLocal(
      db,
      profile,
      scope,
      renamed,
      first.sourceId,
      first.snapshotId,
    );
    assert.notEqual(second.snapshotId, first.snapshotId);
    assert.throws(
      () =>
        importLocal(
          db,
          profile,
          scope,
          renamed,
          first.sourceId,
          first.snapshotId,
        ),
      /CONFLICT/,
    );
    assert.equal(searchSources(db, scope, "two").length, 1);
    assert.equal(searchSources(db, "unrelated", "version").length, 0);
    assert.equal(listSources(db, scope).length, 2);
    const orphan = objectPath(profile, put(profile, Buffer.from("unused")));
    assert.equal(cleanupProfile(db, true).unreferencedObjects.objects, 0);
    const future = Date.now() + 367 * 86400000;
    assert.deepEqual(cleanupProfile(db, true, future).unreferencedObjects, { objects: 1, bytes: 6 });
    assert.ok(existsSync(orphan));
    cleanupProfile(db, false, future);
    assert.equal(existsSync(orphan), false);
    assert.ok(existsSync(objectPath(profile, first.hash)));
    const bundle = await backupProfile(db, profile);
    assert.ok(existsSync(join(bundle.file, "codeatlas.db")));
    await restoreProfile(bundle.file, copy);
    assert.equal(
      readFileSync(objectPath(copy, first.hash), "utf8"),
      "# Example\nversion one\n",
    );
    const restored = openProfile(copy);
    try {
      assert.equal(
        searchSources(restored, scope, "two")[0].snapshotId,
        second.snapshotId,
      );
    } finally {
      restored.close();
    }
    writeFileSync(objectPath(bundle.file, second.hash), "bad");
    await assert.rejects(
      restoreProfile(bundle.file, join(tmp, "invalid")),
      /HASH_MISMATCH/,
    );
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
import { zipSync, strToU8 } from "fflate";

test("bounded document extraction records paragraph and page locators and preserves unreadable originals", () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(tmp);
  try {
    const scope = generate(db, process.cwd(), "setup").scopeId;
    const doc = join(tmp, "guide.docx");
    writeFileSync(
      doc,
      zipSync({
        "word/document.xml": strToU8(
          '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Compact contract</w:t></w:r></w:p></w:body></w:document>',
        ),
      }),
    );
    assert.equal(importLocal(db, tmp, scope, doc).status, "SUCCESS");
    assert.equal(searchSources(db, scope, "Compact")[0].locator.paragraph, 1);
    const pdf = join(tmp, "guide.pdf");
    const stream = "BT /F1 12 Tf 10 20 Td (Solaris transport) Tj ET";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    ];
    let raw = "%PDF-1.4\n";
    const offsets = [0];
    objects.forEach((o, i) => {
      offsets.push(raw.length);
      raw += i + 1 + " 0 obj\n" + o + "\nendobj\n";
    });
    const xref = raw.length;
    raw +=
      "xref\n0 6\n0000000000 65535 f \n" +
      offsets
        .slice(1)
        .map((n) => String(n).padStart(10, "0") + " 00000 n \n")
        .join("") +
      "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      xref +
      "\n%%EOF\n";
    writeFileSync(pdf, raw);
    assert.equal(importLocal(db, tmp, scope, pdf).status, "SUCCESS");
    assert.equal(searchSources(db, scope, "Solaris")[0].locator.page, 1);
    writeFileSync(pdf, "invalid pdf");
    const failed = importLocal(db, tmp, scope, pdf);
    assert.equal(failed.status, "FAILED");
    assert.ok(existsSync(objectPath(tmp, failed.hash)));
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
import { checkUpdates, revise } from "../dist/update.js";
import { taskSource } from "../dist/task-source.js";
import { claim,confirmStopped } from "../dist/tasks.js";
import { submit } from "../dist/submit.js";
import { setSourceValidity, sourceSegments } from "../dist/library.js";
import { verifyPublishedSources, verifyRun } from "../dist/verify.js";

test("an explicit revision pins an external source and rejects an unrelated locator", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(tmp);
  try {
    const repository=protocolRepository(tmp);
    const base = generate(db, repository, "setup", "en-US", {
      artifacts: ["cards"],
    });
    const file = join(tmp, "policy.md");
    writeFileSync(file, "Keep a recovery copy.\nThe project is called CodeAtlas V1.\n");
    const doc = importLocal(db, tmp, base.scopeId, file);
    const refs = [
      { path: "README.md", start: 1, end: 1, quote: "# CodeAtlas V2" },
    ];
    const finish = (task, result) =>
      submit(db, task.taskId, task.leaseId, task.claimEpoch, result);
    const next = (id) => claim(db, id, "test");
    const approve = (task, ref, alreadyRead=false) => {
      const external = Boolean(ref.externalSnapshotId);
      const anchor = external ? ref.segmentId : ref.path;
      const reason = external ? "The segment requires a recovery copy" : "The heading names CodeAtlas V2";
      const verdict = { supported: true, reason, ...(external ? {integrationReview:"The pinned policy describes a requirement; this statement makes no claim about implementation."} : {}), bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason}], findings: [{ fact: 0, status: "supported", reason: reason + " " + anchor + "#L1" }] };
      if(!alreadyRead) taskSource(db, task.taskId, task.leaseId, task.claimEpoch, external
        ? { action: "segments", snapshot: ref.externalSnapshotId, offset: 0 }
        : { action: "read", path: ref.path, start: 1, limit: 1 });
      return finish(task, verdict);
    };
    finish(next(base.runId), {
      summary: "The README names CodeAtlas V2.",
      refs,
    });
    finish(next(base.runId), {
      items: [
        {
          kind: "knowledge_card",
          key: "name",
          title: "Project",
          objective: "Describe project",
        },
      ],
    });
    finish(next(base.runId), {
      markdown: "CodeAtlas V2 (README.md#L1)",
      facts: [{ text: "CodeAtlas V2", ref: 0 }],
      refs,
    });
    approve(next(base.runId), refs[0]);
    // Faults below apply only to this private synthetic database and Git repository.
    const reviseFixed=(snapshotId,id)=>revise(db,base.scopeId,{snapshotId,requestId:id,language:"en-US",targets:[{key:"name",objective:"verify retained inputs"}]});
    const git=(...args)=>execFileSync("git",["-C",repository,...args],{encoding:"utf8"}).trim();
    const originalRef=git("symbolic-ref","HEAD");
    const original=db.prepare("select manifest_json,manifest_hash from scope_snapshots where id=?").get(base.snapshotId);
    git("symbolic-ref","HEAD","refs/heads/unborn-fixture");
    try {
      const h=reviseFixed(base.snapshotId,"unborn-fixed");
      assert.equal(db.prepare("select snapshot_id from generation_runs where id=?").get(h.runId).snapshot_id,base.snapshotId);
      assert.deepEqual(db.prepare("select manifest_json,manifest_hash from scope_snapshots where id=?").get(base.snapshotId),original);
    } finally {git("symbolic-ref","HEAD",originalRef);}
    const makeLegacy = m=>{
      const id=randomUUID(), bytes=JSON.stringify(m);
      db.prepare("insert into scope_snapshots values(?,?,?,?,?)").run(id,base.scopeId,bytes,hash(bytes),Date.now());
      return id;
    };
    const {repositoryId,commit}=JSON.parse(original.manifest_json);
    const countRuns=()=>db.prepare("select count(*) n from generation_runs").get().n;
    const before=countRuns();
    for(const sourcePolicy of [{snapshotMode:"working-tree"},{snapshotMode:"committed",include:["src/**"]}]) {
      assert.throws(()=>reviseFixed(makeLegacy({repositoryId,commit,sourcePolicy}),randomUUID()), /SOURCE_VIEW_UNAVAILABLE/);
    }
    assert.throws(()=>reviseFixed(makeLegacy({repositoryId,commit:"a".repeat(40)}),randomUUID()), /SOURCE_UNAVAILABLE/);
    for (const [bytes, expected, error] of [[JSON.stringify({...JSON.parse(original.manifest_json),manifestVersion:99}),undefined,/UNKNOWN_SNAPSHOT_VERSION/],
                                           [original.manifest_json,"0".repeat(64),/SNAPSHOT_INTEGRITY_ERROR/]]) {
      db.prepare("update scope_snapshots set manifest_json=?,manifest_hash=? where id=?").run(bytes,expected??hash(bytes),base.snapshotId);
      try {assert.throws(()=>verifyRun(db,base.runId,randomUUID()),error);}
      finally {db.prepare("update scope_snapshots set manifest_json=?,manifest_hash=? where id=?").run(original.manifest_json,original.manifest_hash,base.snapshotId);}
    }
    for(const duplicate of ['{"repositoryId":"'+repositoryId+'","commit":"'+commit+'","co\\u006dmit":"'+commit+'"}',
      '{"repositories":[{"repositoryId":"'+repositoryId+'","commit":"'+commit+'","commit":"'+commit+'"}]}']) {
      const id=randomUUID();db.prepare("insert into scope_snapshots values(?,?,?,?,?)").run(id,base.scopeId,duplicate,hash(duplicate),Date.now());
      assert.throws(()=>reviseFixed(id,randomUUID()),/SNAPSHOT_INTEGRITY_ERROR/);
    }
    for (const [field,error] of [["sourcePolicy",/UNKNOWN_SOURCE_POLICY/],["externalSnapshots",/INVALID_EXTERNAL_SNAPSHOT/]]) {
      const bytes=JSON.stringify({repositoryId,commit,[field]:null}),id=randomUUID();
      db.prepare("insert into scope_snapshots values(?,?,?,?,?)").run(id,base.scopeId,bytes,hash(bytes),Date.now());
      assert.throws(()=>reviseFixed(id,randomUUID()),error);
    }
    assert.equal(countRuns(),before);
    db.exec("savepoint b4_successors");
    try {
      const repairSource=revise(db,base.scopeId,{requestId:"failed-source",language:"en-US",targets:[{key:"name",objective:"retain source"}]});
      db.prepare("update run_tasks set state='FAILED',error_json='{}' where run_id=? and task_type='Draft'").run(repairSource.runId);
      db.prepare("update generation_runs set state='PARTIAL' where id=?").run(repairSource.runId);
      const oldRepair=repairFailed(db,repairSource.runId,"stable-repair");
      const oldVerify=verifyRun(db,base.runId,"stable-verify");
      const counts=()=>["generation_runs","run_tasks","knowledge_publications"].map(t=>db.prepare("select count(*) n from "+t).get().n);
      const r0=counts();
      renameSync(repository,repository+".offline");
      try {
        assert.throws(()=>repairFailed(db,repairSource.runId,"new-repair"),/SOURCE_UNAVAILABLE/);
        assert.throws(()=>verifyRun(db,base.runId,"new-verify"),/SOURCE_UNAVAILABLE/);
        assert.equal(repairFailed(db,repairSource.runId,"stable-repair").runId,oldRepair.runId);
        assert.equal(verifyRun(db,base.runId,"stable-verify").runId,oldVerify.runId);
        assert.deepEqual(counts(),r0);
      }finally{renameSync(repository+".offline",repository);}
      writeFileSync(join(repository,"b4-view.txt"),"captured input");
      const work=generate(db,repository,"work-tree-case","en-US",{snapshotMode:"working-tree",include:["b4-view.txt"]});
      try {
        const stored=db.prepare("select manifest_json from scope_snapshots where id=?").get(work.snapshotId);
        const view=JSON.parse(db.prepare("select value_json from runtime_settings where key=?").get("source-view:"+JSON.parse(stored.manifest_json).sourceView).value_json);
        const file=objectPath(tmp,view.files[0].objectKey);
        db.prepare("update generation_runs set snapshot_id=? where id in (?,?)").run(work.snapshotId,base.runId,repairSource.runId);
        renameSync(file,file+".offline");
        try {
          const beforeMissing=counts();
          assert.throws(()=>repairFailed(db,repairSource.runId,"missing-view-repair"),/SOURCE_VIEW_UNAVAILABLE/);
          assert.throws(()=>verifyRun(db,base.runId,"missing-view-verify"),/SOURCE_VIEW_UNAVAILABLE/);
          assert.deepEqual(counts(),beforeMissing);
        }finally{renameSync(file+".offline",file);}
        db.prepare("update generation_runs set snapshot_id=? where id=?").run(base.snapshotId,base.runId);
        db.prepare("update generation_runs set snapshot_id=? where id=?").run(repairSource.snapshotId,repairSource.runId);
      }finally{rmSync(join(repository,"b4-view.txt"));}
      const groupKey="cross-entry-key",groupReq={mode:"individual",repositoryPaths:[repository],language:"en-US",requestId:groupKey};
      const grp=generateWorkspace(db,groupReq); const beforeGroup=counts();
      for(const fn of [
        ()=>revise(db,base.scopeId,{requestId:groupKey,language:"en-US",targets:[{key:"name",objective:"revise"}]}),
        ()=>verifyRun(db,base.runId,groupKey),()=>repairFailed(db,repairSource.runId,groupKey),
        ()=>analyzeSource(db,base.scopeId,doc.sourceId,"en-US",groupKey),
        ()=>startTemplateUpdate(db,base.scopeId,"en-US","unused@1",groupKey)]) assert.throws(fn,/IDEMPOTENCY_CONFLICT/);
      assert.deepEqual(generateWorkspace(db,groupReq),grp);
      for(const key of ["stable-repair","stable-verify","failed-source"]) assert.throws(()=>generateWorkspace(db,{...groupReq,requestId:key}),/IDEMPOTENCY_CONFLICT/);
      assert.deepEqual(counts(),beforeGroup);
    }finally{db.exec("rollback to b4_successors; release b4_successors");}
    const run = revise(db, base.scopeId, {
      requestId: "bind",
      language: "en-US",
      externalSources: [doc.sourceId],
      targets: [{ key: "name", objective: "Include backup policy" }],
    });
    const task = next(run.runId),
      seg = sourceSegments(db, base.scopeId, doc.snapshotId)[0];
    const citation = {
      externalSnapshotId: doc.snapshotId,
      segmentId: seg.id,
      start: 1,
      end: 1,
      quote: "Keep a recovery copy.",
    };
    const body = {
      integration:{action:"ADD_BUSINESS_RULE",reason:"Policy snapshot requires keeping a copy",factRoles:["document_claim"]},
      markdown: `Keep a recovery copy. (${seg.id}#L1)`,
      facts: [{ text: "Keep a recovery copy.", ref: 0 }],
      refs: [citation],
    };
    const analysis = analyzeSource(
      db,
      base.scopeId,
      doc.sourceId,
      "en-US",
      "analyze-policy",
    );
    assert.deepEqual(
      analyzeSource(db, base.scopeId, doc.sourceId, "en-US", "analyze-policy"),
      analysis,
    );
    const analysisTask = claim(db, analysis.runId, "document-reviewer");
    assert.deepEqual(analysisTask.allowedSourceRoots, []);
    assert.throws(
      () => finish(analysisTask, { summary: "Scope", refs }),
      /SOURCE_OUTSIDE_SCOPE/,
    );
    finish(analysisTask, { summary: "Retain a backup.", recommendation:"ADD_BUSINESS_RULE",refs: [citation] });

    const node = getRunTree(db, analysis.runId)[0];
    assert.equal(
      previewNode(db, analysis.runId, node.nodeId).content,
      "Retain a backup.",
    );
    assert.equal(progress(db, analysis.runId).units.published, 0);
    assert.throws(
      () =>
        finish(task, {
          ...body,
          refs: [{ ...citation, externalSnapshotId: "unbound" }],
        }),
      /OUTSIDE_SCOPE/,
    );
    assert.throws(()=>finish(task,{...body,integration:{...body.integration,factRoles:["code_behavior"]}}),/INTEGRATION_FACT_SOURCE_MISMATCH/);
    assert.throws(()=>finish(task,{...body,integration:{...body.integration,action:"FLAG_CONFLICT"}}),/INTEGRATION_FACT_SOURCE_MISMATCH/);
    finish(task, body);
    approve(next(run.runId), citation);
    assert.equal(
      db
        .prepare(
          "select external_snapshot_id from source_references where kind='external' and role='CITED'",
        )
        .get().external_snapshot_id,
      doc.snapshotId,
    );

    const published = db
      .prepare("select revision_id id from knowledge_publications")
      .get();
    const noChange=revise(db,base.scopeId,{requestId:"document-current",language:"en-US",externalSources:[doc.sourceId],targets:[{key:"name",objective:"Check whether current policy changes this card"}]});
    finish(next(noChange.runId),{...body,integration:{...body.integration,action:"NO_CHANGE"}});
    approve(next(noChange.runId),citation);
    assert.equal(db.prepare("select revision_id from knowledge_publications").get().revision_id,published.id);
    assert.equal(db.prepare("select count(*) n from run_events where run_id=? and event_type='integration.unchanged'").get(noChange.runId).n,1);
    const feedback = reportFeedback(db, base.scopeId, {
      type: "missing",
      revisionId: published.id,
      summary: "Confirm the document version",
    });
    assert.equal(feedbackQueue(db, base.scopeId)[0].id, feedback.id);
    assert.throws(
      () => decideFeedback(db, base.scopeId, feedback.id, "resolved"),
      /VERIFIED_CORRECTION_REQUIRED/,
    );
    const correction = reviseFeedback(
      db,
      base.scopeId,
      feedback.id,
      "fix-report",
      "en-US",
    );
    // Model a pre-v2 feedback binding before it is superseded; roll back only this injected branch.
    db.exec("savepoint legacy_feedback_fixture");
    try {
      db.prepare("delete from runtime_settings where key=?").run("feedback-receipt:"+hash("fix-report"));
      db.prepare("update generation_runs set state='CANCELLED' where id=?").run(correction.runId);
      const beforeReplay=()=>db.prepare("select count(*) n from generation_runs").get().n;
      assert.equal(reviseFeedback(db,base.scopeId,feedback.id,"fix-report","en-US").runId,correction.runId);
      reviseFeedback(db,base.scopeId,feedback.id,"next-feedback","en-US");
      const total=beforeReplay();
      assert.equal(reviseFeedback(db,base.scopeId,feedback.id,"fix-report","en-US").runId,correction.runId);
      assert.throws(()=>reviseFeedback(db,base.scopeId,randomUUID(),"fix-report","en-US"),/IDEMPOTENCY_CONFLICT/);
      const stored=JSON.parse(db.prepare("select request_json from generation_runs where id=?").get(correction.runId).request_json);
      const {scope,operation,...inner}=stored;
      assert.throws(()=>revise(db,scope,inner),/IDEMPOTENCY_CONFLICT/);
      assert.equal(beforeReplay(),total);
    }finally{db.exec("rollback to legacy_feedback_fixture; release legacy_feedback_fixture");}
    finish(next(correction.runId), body);
    approve(next(correction.runId), citation);
    assert.equal(
      decideFeedback(db, base.scopeId, feedback.id, "resolved").state,
      "resolved",
    );
    assert.equal(reviseFeedback(db,base.scopeId,feedback.id,"fix-report","en-US").runId,correction.runId);
    assert.throws(()=>reviseFeedback(db,base.scopeId,feedback.id,"fix-report","zh-CN"),/IDEMPOTENCY_CONFLICT/);
    assert.throws(()=>reviseFeedback(db,"other-scope",feedback.id,"fix-report","en-US"),/IDEMPOTENCY_CONFLICT/);
    const legacyReader=createCodeAtlas({repository,profileDirectory:tmp});
    const reader=createCodeAtlasClient({repository,profileDirectory:tmp});
    try {
      assert.throws(()=>legacyReader.checkUpdates("en-US"),/HOST_EXECUTION_DISABLED/);
      assert.throws(()=>legacyReader.feedback({type:"missing",summary:"unapproved mutation"}),/HOST_EXECUTION_DISABLED/);
      await assert.rejects(reader.feedback({scope:{path:repository},type:"missing"}),e=>e.code==="HOST_EXECUTION_DISABLED");
      await assert.rejects(reader.checkUpdates({path:repository}),e=>e.code==="HOST_EXECUTION_DISABLED");
    } finally {legacyReader.close();reader.close();}
    const clash=revise(db,base.scopeId,{requestId:"document-conflict",language:"en-US",externalSources:[doc.sourceId],targets:[{key:"name",objective:"Compare the document project name with the pinned repository"}]});
    const nameCitation={...citation,start:2,end:2,quote:"The project is called CodeAtlas V1."};
    const anchors=`${seg.id}#L2 and README.md#L1`;
    const explanation="The document says CodeAtlas V1; the repository title says CodeAtlas V2.";
    const comparison = {integration:{action:"FLAG_CONFLICT",reason:explanation,factRoles:["comparison"]},markdown:explanation+" ("+anchors+")",facts:[{text:explanation,ref:0,additionalRefs:[1]}],refs:[nameCitation,refs[0]]};
    finish(next(clash.runId),comparison);
    const verifier=next(clash.runId);
    taskSource(db,verifier.taskId,verifier.leaseId,verifier.claimEpoch,{action:"segments",snapshot:doc.snapshotId,offset:0});
    taskSource(db,verifier.taskId,verifier.leaseId,verifier.claimEpoch,{action:"read",path:"README.md",start:1,limit:1});
    const clashVerdict={supported:true,reason:explanation,bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:explanation}],findings:[{fact:0,status:"supported",reason:explanation+" "+anchors}]};
    assert.throws(()=>finish(verifier,clashVerdict),/INTEGRATION_REVIEW_REQUIRED/);
    finish(verifier,{...clashVerdict,integrationReview:explanation});
    const active=db.prepare("select p.revision_id,r.metadata_json,p.conflict from knowledge_publications p join knowledge_revisions r on r.id=p.revision_id").get();
    assert.equal(active.conflict,"DISPUTED");
    assert.deepEqual(JSON.parse(active.metadata_json).integration,comparison.integration);
    const dest=join(tmp,"disputed-export");
    exportKnowledge(db,base.scopeId,"en-US",dest);
    const manifest=JSON.parse(readFileSync(join(dest,"manifest.json"),"utf8"));
    assert.deepEqual(manifest.items[0].integration,comparison.integration);
    assert.equal(manifest.items[0].citations.length,2);
    const pending = revise(db, base.scopeId, {
      requestId: "expires-before-review",
      language: "en-US",
      targets: [{ key: "name", objective: "Review the backup policy" }],
    });
    finish(next(pending.runId), body);
    const review = next(pending.runId);
    taskSource(db,review.taskId,review.leaseId,review.claimEpoch,{action:"segments",snapshot:doc.snapshotId,offset:0});
    setSourceValidity(
      db,
      base.scopeId,
      doc.sourceId,
      doc.snapshotId,
      "EXPIRED",
    );
    db.exec("savepoint isolated_revoked_read");
    try {
      assert.throws(()=>taskSource(db,review.taskId,review.leaseId,review.claimEpoch,{action:"segments",snapshot:doc.snapshotId,offset:0}),/EXTERNAL_SOURCE_UNAVAILABLE/);
      assert.equal(db.prepare("select state from generation_runs where id=?").get(pending.runId).state,"BLOCKED");
    }finally{db.exec("rollback to isolated_revoked_read; release isolated_revoked_read");}
    assert.equal(approve(review, citation,true).error, "EXTERNAL_SOURCE_UNAVAILABLE");
    assert.equal(db.prepare("select state from scheduler_leases where id=?").get(review.leaseId).state,"ACTIVE");
    db.exec("savepoint expired_snapshot_guard");
    try {
      db.prepare("update scheduler_leases set expires_at=0 where id=?").run(review.leaseId);
      assert.throws(()=>approve(review,citation,true),/STALE_LEASE/);
    } finally {db.exec("rollback to expired_snapshot_guard; release expired_snapshot_guard");}
    confirmStopped(db,review.taskId,review.leaseId,review.claimEpoch,"HOST_STOPPED","test");
    assert.equal(db.prepare("select state from scheduler_leases where id=?").get(review.leaseId).state,"RELEASED");
    assert.equal(
      checkUpdates(db, base.scopeId, "en-US").items[0].reason,
      "EXTERNAL_SOURCE_UNAVAILABLE",
    );
    assert.equal(
      db.prepare("select freshness from knowledge_publications").get()
        .freshness,
      "STALE",
    );
    assert.equal(
      sourceImpact(db, base.scopeId, doc.sourceId).publications.length,
      1,
    );
    assert.throws(
      () => removeSource(db, base.scopeId, doc.sourceId, "old"),
      /CONFLICT/,
    );
    assert.equal(
      removeSource(db, base.scopeId, doc.sourceId, doc.snapshotId).enabled,
      false,
    );
    const unreadable=()=>verifyRun(db,analysis.runId,randomUUID());
    assert.throws(unreadable,/EXTERNAL_SOURCE_UNAVAILABLE/);
    const emptyOrNew=externalSources=>revise(db,base.scopeId,{requestId:randomUUID(),language:"en-US",targets:[{key:"name",objective:"move source selection"}],externalSources});
    assert.throws(()=>emptyOrNew(undefined),/EXTERNAL_SOURCE_UNAVAILABLE/);
    const rowFor=run=>JSON.parse(db.prepare("select s.manifest_json from generation_runs r join scope_snapshots s on s.id=r.snapshot_id where r.id=?").get(run.runId).manifest_json);
    assert.deepEqual(rowFor(emptyOrNew([])).externalSnapshots,[]);
    const replacementPath=join(tmp,"other.md");
    writeFileSync(replacementPath,"Another independent requirement.");
    const replacement=importLocal(db,tmp,base.scopeId,replacementPath);
    const replacementRun=emptyOrNew([replacement.sourceId]);
    assert.deepEqual(rowFor(replacementRun).externalSnapshots,[replacement.snapshotId]);
    const replacementTask=next(replacementRun.runId);
    assert.throws(()=>taskSource(db,replacementTask.taskId,replacementTask.leaseId,replacementTask.claimEpoch,{action:"segments",snapshot:doc.snapshotId,offset:0}),/SOURCE_OUTSIDE_SCOPE/);
    const otherAnalysis=analyzeSource(db,base.scopeId,replacement.sourceId,"en-US","other-analysis");
    assert.throws(()=>verifyRun(db,otherAnalysis.runId,randomUUID()),/NO_PUBLISHED_REVISIONS/);
    db.exec("savepoint b4_segment_fault");
    try {
      db.prepare("update external_source_segments set text='different',content_hash=? where snapshot_id=?").run(hash("different"),replacement.snapshotId);
      assert.throws(()=>verifyRun(db,otherAnalysis.runId,randomUUID()),/EXTERNAL_SOURCE_UNAVAILABLE/);
    } finally {db.exec("rollback to b4_segment_fault; release b4_segment_fault");}
    const rawKey=db.prepare("select raw_object_key from external_source_snapshots where id=?").get(replacement.snapshotId).raw_object_key;
    const rawPath=objectPath(tmp,rawKey);
    db.prepare("update generation_runs set operation='generate' where id=?").run(otherAnalysis.runId);
    try{assert.throws(()=>verifyRun(db,otherAnalysis.runId,randomUUID()),/SNAPSHOT_SOURCE_MISSING/);}
    finally{db.prepare("update generation_runs set operation='source_analyze' where id=?").run(otherAnalysis.runId);}
    db.exec("savepoint corrupt_verify");
    const rawBytes=readFileSync(rawPath);writeFileSync(rawPath,"corrupt");
    try{assert.throws(()=>verifyRun(db,otherAnalysis.runId,randomUUID()),/EXTERNAL_SOURCE_UNAVAILABLE/);}
    finally{writeFileSync(rawPath,rawBytes);}
    assert.equal(db.prepare("select state from generation_runs where id=?").get(otherAnalysis.runId).state,"BLOCKED");
    db.exec("rollback to corrupt_verify; release corrupt_verify");
    confirmStopped(db,replacementTask.taskId,replacementTask.leaseId,replacementTask.claimEpoch,"HOST_STOPPED","test");
    db.exec("savepoint pure_source_active");
    try {
      const task=next(otherAnalysis.runId);
      assert.ok(task.leaseId);
      db.exec("savepoint selected_segment");
      try {
        db.prepare("update external_source_segments set text='changed',content_hash=? where snapshot_id=?").run(hash("changed"),replacement.snapshotId);
        assert.throws(()=>taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"segments",snapshot:replacement.snapshotId,offset:0}),/EXTERNAL_SOURCE_UNAVAILABLE/);
        assert.equal(db.prepare("select state from generation_runs where id=?").get(otherAnalysis.runId).state,"BLOCKED");
      } finally {db.exec("rollback to selected_segment; release selected_segment");}
      setSourceValidity(db,base.scopeId,replacement.sourceId,replacement.snapshotId,"EXPIRED");
      assert.throws(()=>taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"segments",snapshot:replacement.snapshotId,offset:0}),/EXTERNAL_SOURCE_UNAVAILABLE/);
      assert.equal(db.prepare("select state from generation_runs where id=?").get(otherAnalysis.runId).state,"BLOCKED");
      confirmStopped(db,task.taskId,task.leaseId,task.claimEpoch,"HOST_STOPPED","test");
    } finally {db.exec("rollback to pure_source_active; release pure_source_active");}
    renameSync(rawPath,rawPath+".unavailable");
    try {
      assert.throws(()=>analyzeSource(db,base.scopeId,replacement.sourceId,"en-US",randomUUID()),/EXTERNAL_SOURCE_UNAVAILABLE/);
      assert.throws(()=>emptyOrNew([replacement.sourceId]),/EXTERNAL_SOURCE_UNAVAILABLE/);
      assert.throws(()=>verifyRun(db,otherAnalysis.runId,randomUUID()),/EXTERNAL_SOURCE_UNAVAILABLE/);
    } finally {renameSync(rawPath+".unavailable",rawPath);}
    assert.equal(searchSources(db, base.scopeId, "recovery").length, 0);
    assert.equal(
      sourceSegments(db, base.scopeId, doc.snapshotId)[0].id,
      seg.id,
    );
    assert.equal(
      verifyPublishedSources(db, base.scopeId, "en-US").status,
      "PASS",
    );
    db.prepare("update external_source_segments set text=? where id=?").run(
      "corrupt\ncorrupt",
      seg.id,
    );
    assert.equal(
      verifyPublishedSources(db, base.scopeId, "en-US").errors[0].reason,
      "SOURCE_HASH_MISMATCH",
    );
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
import { htmlText, fetchDocument } from "../dist/url-source.js";
test("URL import omits document scripts and restricts outbound destinations before connecting", async () => {
  assert.equal(
    htmlText(
      "<head><title>Title</title></head><p>public</p><script>skipped</script><p>body</p>",
    ),
    "public\nbody",
  );
  await assert.rejects(fetchDocument("file:///ignored"), /URL_NOT_ALLOWED/);
  await assert.rejects(fetchDocument("https://127.0.0.1/"), /URL_NOT_PUBLIC/);
});
import {
  reportFeedback,
  reviseFeedback,
  decideFeedback,
  feedbackQueue,
} from "../dist/feedback.js";
