import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { checkBodyAnchors, checkReviewReads, checkRegisteredAnchors, checkBodyReview } from "../dist/grounding.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";

test("visible source ranges and independent reads bind to the reviewed claim epoch", () => {
  const ref = { path: "src/a+b.ts", start: 3, end: 6 };
  const draft = { markdown: "See [implementation](src/a+b.ts#L3-L6).", refs: [ref], facts: [{ref: 0}] };
  checkBodyAnchors(draft.markdown, draft.refs, draft.facts);
  for (const markdown of ["<!-- src/a+b.ts:3 -->", "src/a+b.ts:8", "other/src/a+b.ts:3", draft.markdown + " src/a+b.ts:9"])
    assert.throws(() => checkBodyAnchors(markdown, draft.refs, draft.facts), /BODY_SOURCE/);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("create table source_references(task_id,role,repository_id,commit_sha,path,locator_json,external_snapshot_id,content_hash)");
    const put = (task, epoch, start, end) => db.prepare("insert into source_references values(?,'READ','repo','pin',?,?,null,'fixture')")
      .run(task, ref.path, JSON.stringify({claimEpoch: epoch, start, end}));
    const review = (reason = draft.markdown) => checkReviewReads(db,"verify",2,{repositoryId:"repo",commit:"pin"},draft,[{reason}]);
    put("draft",2,1,9);
    put("verify",1,1,9);
    put("verify",2,3,4);
    put("verify",2,6,6);
    assert.throws(review,/REVIEW_SOURCE_NOT_READ/);
    put("verify",2,5,5);
    assert.throws(() => checkReviewReads(db,"verify",2,{repositoryId:"repo",commit:"pin"},draft,[{reason:"Looks good"}],true), error => {
      assert.equal(error.message, "FINDING_SOURCE_ANCHOR_REQUIRED");
      assert.equal(submissionRepairOf(error).field, "result.findings[0].reason");
      assert.equal(submissionRepairOf(error).referenceIndex, 0);
      return true;
    });
    review();
  } finally { db.close(); }
});

test("new body reviews cover paragraphs, use their own citations and distinguish repositories", () => {
  const refs = [{path:"src/init.js",start:2,end:5},{path:"src/io.js",start:6,end:9}];
  const facts = [{ref:0},{ref:1}];
  const draft = {markdown:"Initialize (src/init.js#L3).\n\nRead (src/io.js#L7).", refs,facts};
  const verdict = [
    {start:1,end:1,facts:[0],status:"supported",reason:"The initialization path starts here."},
    {start:3,end:3,facts:[1],status:"supported",reason:"The I/O branch reads the file."},
  ];
  checkRegisteredAnchors(draft.markdown,refs,facts);
  assert.equal(checkBodyReview(draft,verdict), true);
  assert.throws(() => checkBodyReview({...draft,markdown:draft.markdown+"\nUnregistered claim."},verdict), error => {
    assert.equal(error.message, "BODY_REVIEW_COVERAGE");
    assert.equal(submissionRepairOf(error).line, 4);
    return true;
  });
  assert.throws(() => checkBodyReview(draft,[{...verdict[0],end:3,facts:[0,1]}]), error => {
    assert.equal(error.message, "BODY_REVIEW_PARAGRAPH_REQUIRED");
    const {field,start,end}=submissionRepairOf(error);
    assert.deepEqual({field,start,end}, {field:"result.bodyReview[0]",start:1,end:3});
    return true;
  });
  assert.throws(() => checkBodyReview({...draft, facts:[...facts, {ref:0}]}, verdict), error => {
    assert.equal(error.message, "BODY_REVIEW_COVERAGE");
    assert.equal(submissionRepairOf(error).factIndex, 2);
    return true;
  });
  assert.throws(() => checkBodyReview(draft,[{...verdict[0],facts:[1]},verdict[1]]),/SOURCE_MAPPING/);
  assert.equal(checkBodyReview(draft,[verdict[0],{...verdict[1],status:"contradicted",reason:"The branch actually writes."}]), false);
  for (const extra of ["ghost.ts#L4","wrong/src/init.js:2","src/init.js#L99","src/io.js#L7-"])
    assert.throws(()=>checkRegisteredAnchors(draft.markdown+" "+extra,refs,facts),/BODY_SOURCE/);
  checkRegisteredAnchors(draft.markdown+"\n~~~\nghost.ts#L4\n~~~",refs,facts);
  const workspaceRefs=["a","b"].map(repositoryId=>({...refs[0],repositoryId}));
  assert.throws(()=>checkRegisteredAnchors("src/init.js#L2",workspaceRefs,facts,true),/AMBIGUOUS/);
  checkRegisteredAnchors("a::src/init.js#L2 b::src/init.js#L2",workspaceRefs,facts,true);
});

test("author mappings distinguish an orphan from an independently reviewed source or explicit navigation", async () => {
  const { bodySourceMapping, checkDraftMapping } = await import("../dist/grounding.js");
  const refs = [{path:"lib.js",start:1,end:4},{path:"lib.js",start:2,end:2},{path:"test.js",start:5,end:6}];
  const draft = {markdown:"A claim lib.js#L2\nSee also: [test.js#L5](<https://github.com/a/b/blob/p/test.js#L5>)", refs, facts:[{ref:0}]};
  assert.deepEqual(bodySourceMapping(draft), [{line:1,candidates:[0],missing:[]}]);
  checkDraftMapping(draft);
  assert.throws(() => checkDraftMapping({...draft,markdown:draft.markdown+" shows this always works"}), /DRAFT_SOURCE_WITHOUT_FACT/);
  assert.throws(() => checkDraftMapping({...draft,markdown:"See also: test.js#L20"}), /BODY_SOURCE_RANGE_MISMATCH/);
  assert.equal(checkBodyReview(draft,[{start:1,end:2,status:"contradicted",facts:[0],reason:"Source does not establish this claim."}]), false);
});

test("explicit URI authority ports are prose while source ranges retain their original checks", () => {
  const refs = [{path:"src/config.py",start:1,end:10}];
  const facts = [{ref:0}];
  const anchor = "The proxy is configurable (src/config.py#L4). ";
  const check = value => checkRegisteredAnchors(anchor + value, refs, facts);
  check("| `HTTP_PROXY=http://p:1` | `http://p:1` |");
  check("From (http://p:1) to 'http://p:3'.");
  check("Proxy endpoint: https://proxy.example:65535/path and http://[::1]:8080/.");
  for (const invalid of ["proxy.example:8080", "http://p/some.py:8", "http://p:8-12",
    "http://p:65536", "http://p:80abc", "http://user@proxy.example:8080", "http://p:8/fake.py#L2", "src/config.py#L20",
    "https://outer.example/path=https://p:41", "https://outer.example/?next=https://p:41", "https://outer.example/#https://p:41",
    "https://outer.example/path,https://p:41", "https://outer.example/path;https://p:41", "https://outer.example/path(https://p:41",
    "/http://p:41", "src/http://p:41", "12http://p:41", "src/path=http://p:41"])
    assert.throws(() => check(invalid), /BODY_SOURCE/);
});
