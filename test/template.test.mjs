import {startUpdate} from "../dist/update.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hash,generateWorkspace,generate, openProfile } from "../dist/core.js";
import { installTemplate, checkTemplate, loadTemplate, previewTemplateUpdate, startTemplateUpdate } from "../dist/template.js";
import { editSection } from "../dist/protection.js";
import { readKnowledge } from "../dist/knowledge.js";
import { claim } from "../dist/tasks.js";
import { taskSource } from "../dist/task-source.js";
import { submit } from "../dist/submit.js";
test("explicit template stages section evidence, rejects structure errors and publishes a separate document", () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const db = openProfile(tmp);
  try {
    writeFileSync(
      join(tmp, "manifest.yaml"),
      "schemaVersion: 1\nid: runbook\nversion: 1.0.0\nsupportedScopes: [repository, workspace]\nlanguages: [en-US]\ndocument:\n  templates: {en-US: doc.md}\n  checks: checks.yaml\n",
    );
    writeFileSync(join(tmp, "doc.md"), "# Operate\n## Recovery\n");
    writeFileSync(join(tmp, "checks.yaml"), "required_terms: [recovery]\n");
    const pkg = installTemplate(db, tmp, tmp);
    const run = generate(db, process.cwd(), "template-run", "en-US", {
      template: "runbook@1.0.0",
    });
    const take = () => claim(db, run.runId, "template");
    const finish = (task, body) =>
      submit(db, task.taskId, task.leaseId, task.claimEpoch, body);
    const refs = [
      { path: "README.md", start: 1, end: 1, quote: "# CodeAtlas V2" },
    ];
    finish(take(), { summary: "Project overview", refs });
    for (let i = 0; i < 2; i++) {
      const section = take();
      assert.equal(section.taskType, "SectionEvidence");
      finish(section, { summary: "Fixed source for section", refs });
    }
    const d = take();
    assert.equal(d.input.sections.length, 2);
    assert.equal(d.input.template.hash, pkg.hash);
    const body = {
      markdown: "# Operate\nrecovery README.md#L1",
      refs,
      facts: [{ text: "CodeAtlas V2", ref: 0 }],
    };
    assert.throws(() => finish(d, body), /STRUCTURE_BLOCKER/);
    finish(d, { ...body, markdown: "# Operate\n## Recovery\nrecovery README.md#L1" });
    const review = take();
    taskSource(db,review.taskId,review.leaseId,review.claimEpoch,{action:"read",path:"README.md",start:1,limit:1});
    finish(review, {
      supported: true,
      reason: "ok",
      bodyReview:[{start:1,end:2,facts:[],status:"context",reason:"Section headings"},{start:3,end:3,facts:[0],status:"supported",reason:"The project name matches its heading."}],
      findings: [{ fact: 0, status: "supported", reason: "README.md#L1 names CodeAtlas V2" }],
    });
    assert.equal(
      db
        .prepare(
          "select count(*) n from knowledge_items where kind='custom_document'",
        )
        .get().n,
      1,
    );
    writeFileSync(join(tmp, "doc.md"), "# Changed\n");
    assert.throws(() => installTemplate(db, tmp, tmp), /VERSION_CONFLICT/);
    const old = db.prepare("select item_id item,revision_id revision from knowledge_publications").get();
    const scope = db.prepare("select scope_id id from knowledge_items where id=?").get(old.item).id;
    assert.throws(()=>editSection(db,scope,old.item,"en-US",old.revision,{
      kind:"replace_section",sectionKey:"## Recovery",content:"## Escaping sibling",actor:"operator"
    }),/SECTION_BOUNDARY_CHANGED/);
    const appended = editSection(db,scope,old.item,"en-US",old.revision,{
      kind:"append_section",sectionKey:"## Recovery",content:"### Operator steps\n\nReview the incident notes.",actor:"operator"
    });
    const historical = readKnowledge(db,scope,old.item,"en-US",0,8192,old.revision);
    assert.equal(historical.versionState,"HISTORICAL");
    assert.equal(historical.content,"# Operate\n## Recovery\nrecovery README.md#L1");
    assert.match(readKnowledge(db,scope,old.item,"en-US").content,/Operator steps/);
    const manifestPath = join(tmp,"manifest.yaml");
    writeFileSync(manifestPath,readFileSync(manifestPath,"utf8").replace("1.0.0","1.1.0")+"  rules: rules.md\n");
    writeFileSync(join(tmp,"doc.md"),"# Operate\nReviewed contract\n## Diagnostics\n");
    writeFileSync(join(tmp,"rules.md"),"Discuss incident ownership.");
    installTemplate(db,tmp,tmp);
    const preview=previewTemplateUpdate(db,scope,"en-US","runbook@1.1.0");
    assert.deepEqual(preview.added,["## Diagnostics"]);
    assert.deepEqual(preview.removed,["## Recovery"]);
    assert.deepEqual(preview.modified,["# Operate"]);
    assert.equal(preview.rulesChanged,true);
    assert.deepEqual(preview.conflicts.map(overlay=>overlay.id),[appended.overlayId]);
    assert.throws(()=>startTemplateUpdate(db,scope,"en-US","runbook@1.1.0"),/HUMAN_OVERLAY_REVIEW_REQUIRED/);
    assert.equal(readKnowledge(db,scope,old.item,"en-US").revisionId,appended.revision);
    // Exercise successful selectors in an isolated savepoint. The conflicting
    // live overlay and existing publication are restored at the end.
    db.exec("savepoint b4_template_update");
    try {
      db.prepare("update knowledge_overlays set active=0 where id=?").run(appended.overlayId);
      const upgrade=startTemplateUpdate(db,scope,"en-US","runbook@1.1.0","template-receipt");
      assert.ok(upgrade.runId);
      assert.deepEqual(startTemplateUpdate(db,scope,"en-US","runbook@1.1.0","template-receipt"),upgrade);
      const selected=id=>JSON.parse(db.prepare("select s.manifest_json from scope_snapshots s join generation_runs g on g.snapshot_id=s.id where g.id=?").get(id).manifest_json);
      assert.equal(selected(upgrade.runId).template.selector,"runbook@1.1.0");
      assert.notEqual(selected(upgrade.runId).template.hash,selected(run.runId).template.hash);
      const full=startUpdate(db,scope,"full","template-full","en-US");
      assert.equal(selected(full.runId).template.selector,"runbook@1.0.0");
      assert.deepEqual(startUpdate(db,scope,"full","template-full","en-US"),full);
      const row=db.prepare("select request_hash,request_json from generation_runs where id=?").get(full.runId);
      const altered=JSON.stringify({...JSON.parse(row.request_json),language:"zh-CN"});
      db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(altered,hash(altered),full.runId);
      assert.throws(()=>startUpdate(db,scope,"full","template-full","en-US"),/IDEMPOTENCY_CONFLICT/);
      db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(row.request_json,row.request_hash,full.runId);
      db.prepare("update runtime_settings set value_json=json_remove(value_json,'$.childRequestHash') where key='update-request:template-full'").run();
      assert.deepEqual(startUpdate(db,scope,"full","template-full","en-US"),full);
      for(const change of [{rootKey:"other"}, {exclude:["knowledge/**"]}, {depth:"deep"}, {mode:"system"}, {artifacts:["cards"]}]) {
        const edited=JSON.stringify({...JSON.parse(row.request_json),...change});
        db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(edited,hash(edited),full.runId);
        assert.throws(()=>startUpdate(db,scope,"full","template-full","en-US"),/IDEMPOTENCY_CONFLICT/);
      }
      db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(row.request_json,row.request_hash,full.runId);
      for(const unavailable of ["maxConcurrentTasks","overview"]) {
        db.exec("savepoint missing_original");
        try {
          if(unavailable==="overview") db.prepare("delete from run_tasks where run_id=? and task_key='overview'").run(full.runId);
          else {
            const changed=JSON.stringify({...JSON.parse(row.request_json),maxConcurrentTasks:2});
            db.prepare("update generation_runs set request_json=?,request_hash=? where id=?").run(changed,hash(changed),full.runId);
          }
          assert.throws(()=>startUpdate(db,scope,"full","template-full","en-US"),/REQUEST_IDENTITY_UNVERIFIABLE/);
        } finally { db.exec("rollback to missing_original; release missing_original"); }
      }
      for(const requestId of ["template-full","template-receipt"]) assert.throws(()=>generateWorkspace(db,{requestId,mode:"individual",language:"en-US",repositoryPaths:[process.cwd()]}),/IDEMPOTENCY_CONFLICT/);
    } finally {db.exec("rollback to b4_template_update; release b4_template_update");}

  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
test("native forms preserve front matter and standalone field labels", () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  try {
    writeFileSync(join(tmp, "manifest.yaml"), "schemaVersion: 1\nid: form\nversion: 1.0.0\nsupportedScopes: [repository]\nlanguages: [en-US]\ndocument:\n  templates: {en-US: doc.md}\n");
    const form = "---\nname: Request\n---\n**Problem**\n<!-- description -->\n**Solution**\n";
    writeFileSync(join(tmp, "doc.md"), form);
    const pkg = loadTemplate(tmp);
    assert.deepEqual(pkg.documents["en-US"].headings, ["**Problem**", "**Solution**"]);
    checkTemplate(pkg, "en-US", form + "Proposed change.");
    for (const invalid of [
      form.replace("Request", "Bug"),
      form.replace("**Problem**", ""),
      form.replace("Problem", "TEMP").replace("Solution", "Problem").replace("TEMP", "Solution"),
      form.replace("**Problem**", "<!--\n**Problem**\n-->"),
      "# Feature\n" + form,
    ]) assert.throws(() => checkTemplate(pkg, "en-US", invalid), /STRUCTURE_BLOCKER/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
