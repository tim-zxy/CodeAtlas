import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { backup, DatabaseSync } from "node:sqlite";
import { openProfile, readFile, listFiles, grep } from "../dist/core.js";
import { historicalGenerate as generate } from "./historical-generation.mjs";
import {
  claim,
  heartbeat,
  confirmStopped,
  failStoppedDraft,
} from "../dist/tasks.js";
import { submit } from "../dist/submit.js";

test("committed sources, fenced host workflow, publication index and consistent backup", async () => {
  const tmp = mkdtempSync(join(process.cwd(), "local-test-"));
  const git = (args) =>
    execFileSync("git", ["-C", tmp, ...args], { stdio: "pipe" });
  let db;
  try {
    git(["init", "-q"]);
    writeFileSync(join(tmp, "guide.txt"), "连接池 reuses connections.\n");
    writeFileSync(join(tmp, "notes.txt"), "Connections are pooled.\n");
    git(["add", "guide.txt", "notes.txt"]);
    git([
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "fixture",
    ]);
    mkdirSync(join(tmp, "profile"));
    db = openProfile(join(tmp, "profile"));
    const run = generate(db, tmp, "initial");
    assert.deepEqual(generate(db, tmp, "initial"), { runId: run.runId });
    assert.throws(() => generate(db, tmp, "initial", "en-US"), /IDEMPOTENCY/);
    writeFileSync(join(tmp, "guide.txt"), "working tree change");
    assert.deepEqual(listFiles(tmp, run.commit), ["guide.txt", "notes.txt"]);
    assert.match(readFile(tmp, run.commit, "guide.txt"), /connections/);
    assert.match(grep(tmp, run.commit, "连接池"), /guide.txt/);
    const refs = [
      {
        path: "guide.txt",
        start: 1,
        end: 1,
        quote: "连接池 reuses connections.",
      },
    ];
    const worker = "test-host";
    function finish(task, result) {
      return submit(db, task.taskId, task.leaseId, task.claimEpoch, result);
    }
    const take = () => claim(db, run.runId, worker);
    const overview = take();
    assert.ok(!overview.input.discovery && !overview.input.smallRepository);
    assert.match(overview.acceptance.join(" "), /root files and small subsystems/);
    const { taskSource } = await import("../dist/task-source.js");
    const source = taskSource(
      db,
      overview.taskId,
      overview.leaseId,
      overview.claimEpoch,
      { action: "read", path: "guide.txt", start: 1, limit: 2 },
    );
    assert.equal(source.end, 1);
    assert.equal(source.content, "连接池 reuses connections.");
    assert.throws(
      () =>
        taskSource(db, overview.taskId, overview.leaseId, 2, {
          action: "list",
          offset: 0,
          limit: 5,
        }),
      /STALE_LEASE/,
    );
    assert.equal(take().waitReason, "CAPACITY");
    assert.throws(
      () => heartbeat(db, overview.taskId, overview.leaseId, 2),
      /STALE_LEASE/,
    );
    heartbeat(db, overview.taskId, overview.leaseId, 1);
    assert.throws(
      () =>
        finish(overview, {
          summary: "Overview",
          refs: [{ ...refs[0], end: 8 }],
        }),
      /LOCATOR/,
    );
    const body = { summary: "Connection pooling", refs };
    finish(overview, body);
    assert.equal(finish(overview, body).replayed, true);
    const planning = take();
    assert.match(planning.acceptance.join(" "), /candidate topics against the fixed source/);
    assert.equal(planning.input.overviewEvidence[0].path, "guide.txt");
    assert.throws(() => finish(planning, {
      items: ["wiki_page", "knowledge_card"].map((kind) => ({
        key: "pool", title: "连接池", kind, objective: "Explain reuse",
      })),
    }), /DUPLICATE_PLAN_KEY/);
    finish(planning, {
      items: ["wiki_page", "knowledge_card"].map((kind) => ({
        key: kind,
        title: "连接池",
        kind,
        objective: "Explain reuse",
        evidence: [0],
      })),
    });
    let repaired = false, crashed = false;
    for (let i = 0; i < 6; i++) {
      const t = take();
      if (t.taskType === "Draft") {
        assert.match(t.acceptance.join(" "), /Standard explains the actual implementation/);
        assert.throws(() => finish(t, {
          markdown: "Body", facts: [{ text: "checkable assertion", ref: 0 }], refs,
        }), /SCHEMA_EXAMPLE_IN_DRAFT/);
        finish(t, {
          markdown: "连接池 connections guide.txt#L1",
          facts: [{ text: "Reuses connections", ref: 0 }],
          refs,
        });
      } else {
        assert.match(t.acceptance.join(" "), /missing material steps/);
        assert.throws(() => finish(t, {
          supported: true, reason: "per-fact evidence, limitations and required repairs",
        }), /SCHEMA_EXAMPLE_IN_VERDICT/);
        assert.throws(() => finish(t, {
          supported: true, reason: "Checked the source",
          findings: [{ fact: 0, status: "supported", reason: "specific evidence from the fixed source" }],
        }), /SCHEMA_EXAMPLE_IN_VERDICT/);
        assert.ok(t.input.draft.markdown);
        if (!repaired) {
          finish(t, {
            supported: false,
            findings: [
              {
                fact: 0,
                status: "insufficient",
                reason: "Clarify the direct line",
              },
            ],
            reason: "Clarify the exact source line",
          });
          repaired = true;
          continue;
        }
        taskSource(db,t.taskId,t.leaseId,t.claimEpoch,{action:"read",path:"guide.txt",start:1,limit:1});
        const verdict = {
          supported: true,
          bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"The guide identifies connection reuse."}],
          findings: [
            {
              fact: 0,
              status: "supported",
              reason: "guide.txt#L1 explicitly describes connection reuse",
            },
          ],
          reason: "Checked the pinned source line",
        };
        if (!crashed) {
          const count = table => db.prepare(`select count(*) n from ${table}`).get().n;
          const tables = ["knowledge_revisions", "knowledge_publications", "knowledge_fts", "source_references"];
          const before = tables.map(count);
          const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
            import { openProfile } from "./dist/core.js";
            import { submit } from "./dist/submit.js";
            const [profile, id, lease, epoch, verdict] = JSON.parse(process.argv[1]);
            const db = openProfile(profile);
            db.function("stop_writer", () => process.exit(79));
            db.exec("create temp trigger interrupt_publish after insert on knowledge_publications begin select stop_writer(); end");
            submit(db, id, lease, epoch, verdict);
          `, JSON.stringify([join(tmp,"profile"), t.taskId, t.leaseId, t.claimEpoch, verdict])], { encoding: "utf8", timeout: 15000 });
          assert.equal(child.status, 79, child.stderr);
          assert.deepEqual(tables.map(count), before);
          assert.equal(db.prepare("pragma integrity_check").get().integrity_check, "ok");
          assert.equal(db.prepare("select state from run_tasks where id=?").get(t.taskId).state, "RUNNING");
          crashed = true;
        }
        finish(t, verdict);
      }
    }
    assert.equal(
      db.prepare("select state from generation_runs").get().state,
      "COMPLETED",
    );
    assert.equal(
      db.prepare("select count(*) n from knowledge_publications").get().n,
      2,
    );
    assert.ok(crashed, "the publication transaction was interrupted and retried");
    const { inspectGlobalQuality, submitGlobalQuality, globalQualityRecord, globalQualityStatus } = await import("../dist/global-quality.js");
    const packet = inspectGlobalQuality(db, run.runId);
    assert.equal(packet.ready, true);
    assert.equal(packet.status, "NOT_REVIEWED");
    assert.equal(inspectGlobalQuality(db, run.runId, 1, 1).fingerprint, packet.fingerprint);
    const evidence = packet.pages.map(p => p.revisionId);
    const assessment = {
      reviewer: "fixture independent reviewer", fingerprint: packet.fingerprint, previousReviewId: null,
      assessments: packet.dimensions.map(dimension => ({
        dimension, verdict: "PASS", observation: "Examined the two fixture revisions.", revisionIds: evidence,
      })),
    };
    // Isolate the feedback created by this check from the subsequent feedback workflow.
    db.exec("savepoint global_review_test");
    const gaps = structuredClone(assessment);
    gaps.assessments[0].verdict = "NEEDS_REVISION";
    assert.throws(() => submitGlobalQuality(db, run.runId, gaps), /MISSING_GLOBAL_CORRECTION/);
    gaps.assessments[0].correction = "Show how the fixture establishes connection reuse.";
    const returned = submitGlobalQuality(db, run.runId, gaps);
    assert.equal(returned.verdict, "NEEDS_REVISION");
    assert.equal(submitGlobalQuality(db, run.runId, gaps).reviewId, returned.reviewId);
    assert.ok(db.prepare("select 1 from feedback_events where id=? and revision_id=?").get(returned.corrections[0].feedbackId, evidence[0]));
    assert.throws(() => submitGlobalQuality(db, run.runId, assessment), /STALE_GLOBAL_REVIEW/);
    assessment.previousReviewId = returned.reviewId;
    const pass = submitGlobalQuality(db, run.runId, assessment);
    assert.equal(globalQualityStatus(db, run.runId).status, "PASS");
    db.exec("savepoint replacement");
    db.prepare(`insert into knowledge_revisions
      select 'replacement-revision',item_id,language,revision_no+1,title,slug,content_format,content,
      content_hash,snapshot_id,run_id,origin,verification,key_facts_json,metadata_json,created_at
      from knowledge_revisions where id=?`).run(evidence[0]);
    db.prepare("update knowledge_publications set revision_id='replacement-revision' where revision_id=?").run(evidence[0]);
    assert.equal(globalQualityStatus(db, run.runId).status, "STALE");
    const replacement = inspectGlobalQuality(db, run.runId);
    assert.throws(() => submitGlobalQuality(db, run.runId, {
      ...assessment, previousReviewId:pass.reviewId, fingerprint:replacement.fingerprint,
    }), /INVALID_GLOBAL_REVISION/);
    db.exec("rollback to replacement; release replacement");
    db.prepare("update generation_runs set plan_version=plan_version+1 where id=?").run(run.runId);
    assert.equal(globalQualityStatus(db, run.runId).status, "STALE");
    assert.equal(globalQualityRecord(db, run.runId, pass.reviewId).verdict, "PASS");
    assert.throws(() => submitGlobalQuality(db, run.runId, {...assessment, previousReviewId:pass.reviewId}), /STALE_GLOBAL_REVIEW/);
    db.exec("rollback to global_review_test; release global_review_test");
    for (const word of ["连接", "connections"])
      assert.equal(
        db
          .prepare(
            "select count(*) n from knowledge_fts where knowledge_fts match ?",
          )
          .get(word).n,
        2,
      );
    const { verifyRun } = await import("../dist/verify.js");
    const review = verifyRun(db, run.runId, "review");
    for (let i = 0; i < 2; i++) {
      const task = claim(db, review.runId, worker);
      assert.equal(task.taskType, "ReviewRevision");
      assert.equal(task.input.revision.facts.length, 1);
      assert.throws(
        () => finish(task, {
          findings: [{ fact: 0, status: "supported", reason: "specific evidence from the fixed source" }],
        }),
        /SCHEMA_EXAMPLE_IN_VERDICT/,
      );
      taskSource(db,task.taskId,task.leaseId,task.claimEpoch,{action:"read",path:"guide.txt",start:1,limit:1});
      finish(task, {
        bodyReview:[{start:1,end:1,facts:[0],status:i === 0 ? "insufficient" : "supported",reason:"The statement concerns connection pooling."}],
        findings: [
          {
            fact: 0,
            status: i === 0 ? "insufficient" : "supported",
            reason: "guide.txt#L1 describes pooled connections",
          },
        ],
      });
    }
    assert.equal(
      db
        .prepare("select state from generation_runs where id=?")
        .get(review.runId).state,
      "PARTIAL",
    );
    assert.equal(
      db
        .prepare(
          "select count(*) n from knowledge_publications where conflict='DISPUTED'",
        )
        .get().n,
      1,
    );
    const file = join(tmp, "backup.db");
    await backup(db, file);
    const restored = new DatabaseSync(file);
    try {
      assert.equal(
        restored.prepare("pragma integrity_check").get().integrity_check,
        "ok",
      );
      assert.equal(
        restored.prepare("select count(*) n from knowledge_revisions").get().n,
        2,
      );
    } finally {
      restored.close();
    }
    const { revise } = await import("../dist/update.js");
    const current = db
      .prepare(
        "select k.scope_id,k.logical_key,p.revision_id from knowledge_items k join knowledge_publications p on p.item_id=k.id where p.conflict='NONE'",
      )
      .get();
    const add = revise(db, current.scope_id, {
      requestId: "supplement",
      language: "zh-CN",
      targets: [
        {
          key: current.logical_key,
          objective: "Add a cited clarification",
          mode: "append",
        },
      ],
    });
    const draft = claim(db, add.runId, worker);
    const base = draft.input.previous;
    assert.throws(
      () =>
        finish(draft, {
          markdown: "Lost existing content guide.txt#L1",
          facts: [{ text: "New", ref: 0 }],
          refs,
        }),
      /PRESERVE_EXISTING/,
    );
    finish(draft, {
      markdown: base.markdown + "\n\nSupplement notes.txt#L1",
      facts: [
        {
          ...base.facts[0],
          additionalRefs: [
            ...(base.facts[0].additionalRefs ?? []),
            refs.length,
          ],
        },
        ...base.facts.slice(1),
        { text: "Additional supported claim", ref: refs.length },
      ],
      refs: [
        ...refs,
        {
          path: "notes.txt",
          start: 1,
          end: 1,
          quote: "Connections are pooled.",
        },
      ],
    });
    const verifier = claim(db, add.runId, worker);
    for (const path of ["guide.txt","notes.txt"])
      taskSource(db,verifier.taskId,verifier.leaseId,verifier.claimEpoch,{action:"read",path,start:1,limit:1});
    assert.throws(
      () =>
        finish(verifier, {
          supported: true,
          reason: "Summary without per-fact evidence",
        }),
      /INCOMPLETE_FACT_REVIEW/,
    );
    finish(verifier, {
      supported: true,
      reason: "Verified both claims",
      bodyReview:[{start:1,end:1,facts:[0],status:"supported",reason:"The guide describes pooling."},{start:3,end:3,facts:[1],status:"supported",reason:"The notes confirm the supplementary detail."}],
      findings: verifier.input.draft.facts.map((_, fact) => ({
        fact,
        status: "supported",
        reason: "guide.txt#L1 and notes.txt#L1 both describe pooled connections",
      })),
    });
    const prior = db
      .prepare("select content from knowledge_revisions where id=?")
      .get(current.revision_id);
    assert.equal(prior.content, base.markdown);
    const { getContext } = await import("../dist/knowledge.js");
    const pathContext = getContext(db, current.scope_id, "notes.txt");
    assert.equal(pathContext.items[0].logicalKey, current.logical_key);
    db.exec("savepoint context_budget");
    const longBody = "Context budget example. ".repeat(95) + "End of example.";
    db.prepare("update knowledge_revisions set content=? where id=?").run(longBody, pathContext.items[0].revisionId);
    assert.equal(getContext(db, current.scope_id, "notes.txt", "zh-CN", 16000).items[0].content, longBody);
    const compact = getContext(db, current.scope_id, "notes.txt", "zh-CN", 200);
    assert.ok(compact.items.reduce((n, item) => n + Array.from(item.content).length + item.evidenceFacts.reduce((m, fact) => m + fact.text.length, 0), 0) <= 200);
    db.exec("rollback to context_budget; release context_budget");
    assert.ok(
      pathContext.items[0].evidenceFacts.some((f) =>
        f.refs.includes(refs.length),
      ),
    );
    const failed = revise(db, current.scope_id, {
      requestId: "reject-change",
      language: "zh-CN",
      targets: [{ key: current.logical_key, objective: "Review replacement" }],
    });
    for (let i = 0; i < 3; i++) {
      const d = claim(db, failed.runId, worker);
      if (i > 0) assert.equal(d.input.rejectedDraft.markdown, "Not supported guide.txt#L1");
      finish(d, {
        markdown: "Not supported guide.txt#L1",
        facts: [{ text: "Unsupported claim", ref: 0 }],
        refs,
      });
      const v = claim(db, failed.runId, worker);
      finish(v, {
        supported: false,
        reason: "Claim not established by the source",
        findings: [
          { fact: 0, status: "insufficient", reason: "Missing evidence" },
        ],
      });
    }
    const { repairFailed } = await import("../dist/repair.js");
    const fix = repairFailed(db, failed.runId, "explicit-fix");
    assert.equal(fix.units, 1);
    assert.equal(
      repairFailed(db, failed.runId, "explicit-fix").runId,
      fix.runId,
    );
    const repair = claim(db, fix.runId, worker);
    assert.match(repair.input.repair, /not established/);
    assert.equal(repair.input.rejectedDraft.markdown, "Not supported guide.txt#L1");
    assert.equal(repair.input.repairEvidence[0].text, "Unsupported claim");
    assert.equal(repair.input.repairEvidence[0].locators[0].path, refs[0].path);
    assert.equal(repair.input.repairEvidence[0].locators[0].quote, undefined);
    assert.equal(repair.input.sourceRun, failed.runId);
    const { checkUpdates, startUpdate } = await import("../dist/update.js");
    const { reportFeedback } = await import("../dist/feedback.js");
    const countRuns = () =>
      db.prepare("select count(*) n from generation_runs").get().n;
    const { protectPublication } = await import("../dist/protection.js");
    const publication = db
      .prepare(
        "select item_id,revision_id from knowledge_publications where language='zh-CN' limit 1",
      )
      .get();
    const protect = (revision, on) =>
      protectPublication(
        db,
        current.scope_id,
        publication.item_id,
        "zh-CN",
        revision,
        on,
      );
    assert.throws(() => protect("stale", true), /PUBLICATION_CONFLICT/);
    assert.equal(protect(publication.revision_id, true).protected, true);
    protect(publication.revision_id, true);
    assert.equal(
      db
        .prepare("select count(*) n from knowledge_overlays where active=1")
        .get().n,
      1,
    );
    assert.equal(protect(publication.revision_id, false).protected, false);
    const { cleanupProfile } = await import("../dist/cleanup.js");
    const { events } = await import("../dist/progress.js");
    db.prepare("update run_events set created_at=0 where run_id=?").run(
      run.runId,
    );
    const dry = cleanupProfile(db, true);
    assert.ok(dry.events > 0);
    assert.ok(events(db, run.runId).length);
    assert.equal(cleanupProfile(db, false).events, dry.events);
    assert.throws(() => events(db, run.runId), /RESYNC_REQUIRED/);
    assert.equal(cleanupProfile(db, false).events, 0);
    const before = countRuns();
    assert.ok(
      reportFeedback(db, current.scope_id, {
        type: "missing",
        revisionId: current.revision_id,
        summary: "Document lease recovery",
      }).id,
    );
    assert.throws(
      () =>
        reportFeedback(db, current.scope_id, {
          type: "incorrect",
          itemId: "elsewhere",
        }),
      /OUTSIDE_SCOPE/,
    );
    assert.equal(countRuns(), before);
    assert.equal(
      startUpdate(db, current.scope_id, "affected", "nothing-changed").state,
      "UNCHANGED",
    );
    git(["add", "guide.txt"]);
    git([
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "change contract",
    ]);
    const preview = checkUpdates(db, current.scope_id);
    assert.ok(preview.items.every((i) => i.reason === "CITED_PATH_CHANGED"));
    assert.equal(
      db
        .prepare(
          "select count(*) n from knowledge_publications where freshness='AFFECTED'",
        )
        .get().n,
      2,
    );
    const update = startUpdate(
      db,
      current.scope_id,
      "affected",
      "contract-change",
    );
    assert.equal(update.count, 2);
    assert.equal(
      startUpdate(db, current.scope_id, "affected", "contract-change").runId,
      update.runId,
    );
    assert.throws(
      () => startUpdate(db, current.scope_id, "full", "contract-change"),
      /IDEMPOTENCY_CONFLICT/,
    );
    git(["mv", "guide.txt", "guide-new.txt"]);
    git([
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-qm",
      "rename",
    ]);
    assert.ok(startUpdate(db, current.scope_id, "affected", "replan").runId);
    const exhausted = revise(db, current.scope_id, {
      requestId: "stopped-draft",
      language: "zh-CN",
      targets: [
        { key: current.logical_key, objective: "Check the renamed contract" },
      ],
    });
    let last;
    for (let i = 0; i < 3; i++) {
      last = claim(db, exhausted.runId, "stopped-host");
      assert.throws(
        () =>
          failStoppedDraft(
            db,
            last.taskId,
            last.leaseId,
            last.claimEpoch,
            "unsupported locator",
          ),
        /STALE_LEASE/,
      );
      confirmStopped(
        db,
        last.taskId,
        last.leaseId,
        last.claimEpoch,
        "HOST_STOPPED",
      );
    }
    const terminal = failStoppedDraft(
      db,
      last.taskId,
      last.leaseId,
      last.claimEpoch,
      "unsupported locator",
    );
    assert.deepEqual(terminal, { state: "FAILED", runState: "PARTIAL" });
    const { repairFailed: repairExhausted } = await import("../dist/repair.js");
    assert.equal(
      repairExhausted(db, exhausted.runId, "repair-stopped").units,
      1,
    );
  } finally {
    db?.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
