import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { hash } from "../dist/core.js";
import { evaluateMarkdownReview, markdownReusableSections, markdownSectionPage, observedMarkdownPage,
  semanticMarkdownReviewSchemaId } from "../dist/markdown-production.js";
import { ClaimSources } from "../dist/standalone-sources.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";
import { semanticMarkdownReviewToolSchemas, validateSemanticMarkdownReviewToolInput } from "../dist/markdown-semantic.js";

const ids = ["s"+"1".repeat(24),"s"+"2".repeat(24),"s"+"3".repeat(24)];
const [flow,policy,diagnosis] = ids;
const epoch = 2, taskId = "fixture-review", owner = "independent-reviewer", author = "fixture-author";
const handle = "E123456789abc";
const firstDecision = "Reuse a 🧪 ready connection when available.";
const policyDecision = "A pool returns at most two idle connections.";
const hidden = "private invisible fixture sentence";
const literal = "<!-- visible literal in fenced HTML -->";
const parts = [
  "# Runtime\n\n"+firstDecision+"\nSee src/pool.js#L1.\n\n- First task step\n- Second task step\n\n",
  "## Policy\n\n"+policyDecision+"\nSee src/pool.js#L1 and src/pool.js#L5.\n\n| Case | Result |\n| --- | --- |\n| idle | reuse |\n\n",
  "## Diagnosis\n\nA visible sentence. <!-- "+hidden+" -->\n\n```html\n"+literal+"\n```\n\n```mermaid\ngraph TD; A --> B\n```\n",
];
const refs = [1,5].map(start=>({refId:"registered-"+start,repositoryId:"repo",path:"src/pool.js",start,end:start,quote:"fixed"}));
const selectors = {flow:{chapter:flow,ordinal:1},policy:{chapter:policy,ordinal:1},limit:{chapter:policy,ordinal:2}};
const source = {root:"fixture", repositoryId:"repo", commit:"fixture-commit"};

function fixture(t,{card=true,pieces=parts}={}) {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec(`create table source_references(task_id,repository_id,commit_sha,path,role,observation,locator_json)`);
  const markdown = pieces.join("");
  const draftHash = hash(markdown);
  let from = 0;
  const sections = pieces.map((body,index)=>{
    const end = from+body.length;
    const part = {id:ids[index],heading:body.split("\n")[0],from,end,hash:hash(body),
      refs:index===0 ? ["registered-1"] : index===1 ? ["registered-1","registered-5"] : []};
    from = end;
    return part;
  });
  const draft = {markdown,refs,facts:[],markdownV1:{draftHash,sections,author,
    ...(card ? {cardCategory:"decision"} : {}),diagrams:{diagrams:1,syntax:"NOT_RUN"}}};
  const input = {...source,markdownReviewSchema:semanticMarkdownReviewSchemaId,keyKnowledge:["How is it reused?"],acceptance:["Show the idle limit."]};
  const page = (chapter,offset=0,limit=16000,numbered=false)=>
    markdownSectionPage(draft,draftHash,chapter,offset,limit,numbered,true,true);
  const deliver = read=>{input.markdownReceipt = observedMarkdownPage(input.markdownReceipt,epoch,read);};
  function deliverAll(limit=16000) {
    for (const chapter of ids)
      for (let offset=0; offset!==null;) {
        const read = page(chapter,offset,limit);
        deliver(read);
        offset = read.nextOffset;
      }
  }
  const observe = (start,end=start)=>db.prepare("insert into source_references values(?,?,?,?,?,?,?)").run(
    taskId,source.repositoryId,source.commit,"src/pool.js","READ","observed",JSON.stringify({start,end,claimEpoch:epoch}));
  const observed = new ClaimSources(id=>id===handle ? {refId:"fixed-read",repositoryId:"repo",commit:source.commit,path:"src/pool.js",
    start:22,end:22,content:"Independent fixed branch proves a counterexample.",nextLine:null} : undefined);
  const evaluate = (result,verifier=owner,claimEpoch=epoch)=>evaluateMarkdownReview(db,taskId,claimEpoch,verifier,input,draft,result,observed);
  const approve = {
    draftHash,decision:"approve",
    checks:Object.fromEntries(ids.map(chapter=>[chapter,{judgement:"Reviewed exceptions, examples and actual source behavior."}])),
    coverage:{
      q1:{chapters:[flow,policy],evidence:[selectors.flow,selectors.policy],judgement:"The actual available branch explains reuse."},
      q2:{chapters:[policy],evidence:[selectors.limit],judgement:"The source establishes the maximum idle count."},
    },
    facts:[
      {id:"limit",target:{chapter:policy,excerpt:policyDecision},evidence:[selectors.limit]},
      {id:"reuse",target:{chapter:flow,excerpt:firstDecision},evidence:[selectors.flow,selectors.policy]},
    ],
    ...(card ? {card:{summary:"reuse",constraints:["limit"],guidance:["reuse"]}} : {}),
  };
  const revise = {draftHash,decision:"revise",issues:[{
    target:{chapter:flow,excerpt:firstDecision},severity:"BLOCKER",evidence:[{sourceId:handle}],
    why:"A fixed branch disproves the claimed general rule.",repair:"State the actual condition and retain the exception.",
  }]};
  return {draft,input,page,deliver,deliverAll,observe,evaluate,approve,revise};
}

test("semantic negative proof records only problem chapters and rejects branch contamination", t=>{
  const {draft,input,deliverAll,evaluate,revise} = fixture(t);
  assert.throws(()=>evaluate(revise),/MARKDOWN_REVIEW_NOT_DELIVERED/);
  deliverAll(9);
  assert.throws(()=>evaluate(revise,author),/INDEPENDENT_REVIEW_REQUIRED/);
  assert.throws(()=>evaluate(revise,owner,epoch+1),/MARKDOWN_REVIEW_NOT_DELIVERED/);
  assert.throws(()=>evaluate({...revise,draftHash:"0".repeat(64)}),/DRAFT_CHANGED/);
  assert.throws(()=>evaluate({...revise,facts:[]}),error=>error.message==="INVALID_TASK_RESULT" &&
    submissionRepairOf(error).field==="result.facts");
  assert.throws(()=>evaluate({...revise,"private-unrecognized-key":[]}),error=>error.message==="INVALID_TASK_RESULT" &&
    submissionRepairOf(error).field==="result");
  assert.throws(()=>evaluate({...revise,issues:[{...revise.issues[0],severity:"WARNING"}]}),/INCONSISTENT_VERDICT/);
  const valid = {...revise,issues:[...revise.issues,{
    ...revise.issues[0],target:{chapter:policy,requirement:"q2"},severity:"WARNING",
    why:"The source was consulted but the named requirement still needs a complete discussion.",
  }]};
  const result = evaluate(valid);
  assert.equal(result.supported,false);
  assert.deepEqual(result.review.sections.map(({id,verdict})=>[id,verdict]),[[flow,"BLOCKER"],[policy,"WARNING"]]);
  assert.equal(result.review.sections[0].findings[0].statement,firstDecision);
  assert.match(result.review.sections[1].findings[0].statement,/^Missing planned requirement:/);
  assert.deepEqual(result.review.planCoverage,[]);
  assert.deepEqual(result.review.keyFacts,[]);
  assert.deepEqual(result.content.facts,[]);
  assert.equal(result.content.card,undefined);
  assert.equal(result.checkpoint.epoch,epoch);
  assert.equal(result.checkpoint.verifier,owner);
  assert.equal(result.checkpoint.draftHash,revise.draftHash);
  assert.deepEqual(result.checkpoint.sections,draft.markdownV1.sections);
  assert.deepEqual(result.checkpoint.review,result.review);
  assert.deepEqual(markdownReusableSections(draft,input,{...result.checkpoint,verifierConfiguration:"same"},owner,"same"),[]);
});

test("derived Verification tool schemas are disjoint and retain their carrier's evidence and roles",t=>{
  const {approve,revise}=fixture(t);
  const {draftHash,decision,card,...wiki}=approve;
  const {draftHash:reviseHash,decision:reviseDecision,...problems}=revise;
  const cardInput={...wiki,card};
  const wikiSchemas=semanticMarkdownReviewToolSchemas(false);
  const cardSchemas=semanticMarkdownReviewToolSchemas(true);
  assert.deepEqual(wikiSchemas.approve.required,["checks","coverage","facts"]);
  assert.deepEqual(cardSchemas.approve.required,["checks","coverage","facts","card"]);
  assert.deepEqual(wikiSchemas.revise.required,["issues"]);
  assert.equal("draftHash" in cardSchemas.approve.properties,false);
  assert.equal("decision" in cardSchemas.revise.properties,false);
  assert.doesNotThrow(()=>validateSemanticMarkdownReviewToolInput("approve",false,wiki));
  assert.doesNotThrow(()=>validateSemanticMarkdownReviewToolInput("approve",true,cardInput));
  assert.doesNotThrow(()=>validateSemanticMarkdownReviewToolInput("revise",true,problems));
  assert.throws(()=>validateSemanticMarkdownReviewToolInput("approve",true,wiki),/INVALID_TASK_RESULT/);
  assert.throws(()=>validateSemanticMarkdownReviewToolInput("approve",false,cardInput),/INVALID_TASK_RESULT/);
  assert.throws(()=>validateSemanticMarkdownReviewToolInput("revise",false,{...problems,decision:"revise"}),/INVALID_TASK_RESULT/);
  const locator=cardSchemas.approve.properties.facts.items.properties.target;
  assert.deepEqual(locator.anyOf.map(choice=>choice.required),[["block"],["chapter","excerpt"]]);
  assert.ok(locator.anyOf.every(choice=>choice.additionalProperties===false));
  const evidence=cardSchemas.approve.properties.facts.items.properties.evidence.items;
  assert.deepEqual(evidence.required,["chapter","ordinal"]);
});

test("verification shape errors identify mixed locators and their complete allowed choices",t=>{
  const {approve,revise}=fixture(t);
  const blocker=structuredClone(revise);
  blocker.issues[0].target={chapter:flow,excerpt:firstDecision,requirement:"q1"};
  const approval=structuredClone(approve);
  approval.facts[0].target={...approval.facts[0].target,block:"b1"};
  const extraChapter=structuredClone(approve);
  extraChapter.facts[0].target={block:"b1",chapter:flow};
  const extraExcerpt=structuredClone(approve);
  extraExcerpt.facts[0].target={block:"b1",excerpt:firstDecision};
  const misplaced=structuredClone(approve);
  misplaced.facts[0].excerpt=firstDecision;
  for(const [result,field,choices] of [
    [approval,"result.facts[0].target","{block} or {chapter, excerpt}"],
    [extraChapter,"result.facts[0].target.chapter","{block} or {chapter, excerpt}"],
    [extraExcerpt,"result.facts[0].target.excerpt","{block} or {chapter, excerpt}"],
    [misplaced,"result.facts[0].excerpt","{block} or {chapter, excerpt}"],
    [blocker,"result.issues[0].target","{block} or {chapter, excerpt} or {chapter, requirement}"],
  ]){
    const {decision,draftHash,...toolInput}=result;
    assert.throws(()=>validateSemanticMarkdownReviewToolInput(decision,true,toolInput),error=>{
      assert.equal(error.message,"INVALID_TASK_RESULT");
      assert.equal(submissionRepairOf(error).field,field);
      assert.ok(submissionRepairOf(error).reason.includes(choices));
      return true;
    });
  }
});

test("semantic approval binds all explicit checks, registered cross-chapter proof and Card IDs", t=>{
  const {deliverAll,observe,evaluate,approve} = fixture(t);
  deliverAll();
  observe(1);
  assert.throws(()=>evaluate(approve),/REVIEW_SOURCE_NOT_READ/);
  observe(5);
  assert.throws(()=>evaluate({...approve,facts:[{...approve.facts[0],evidence:[{sourceId:handle}]}]}),/INVALID_TASK_RESULT/);
  const split = structuredClone(approve);
  split.coverage.q1 = {chapters:[flow],evidence:[selectors.flow],judgement:"Single flow chapter."};
  split.coverage.q2 = {chapters:[policy],evidence:[selectors.policy],judgement:"Single policy chapter."};
  assert.throws(()=>evaluate(split),/INVALID_MARKDOWN_FACT_SOURCE/,"Union of separate coverages is insufficient");
  const masked = structuredClone(approve);
  masked.coverage.q1.chapters = [flow];
  assert.throws(()=>evaluate(masked),error=>error.message==="INVALID_PLAN_COVERAGE" &&
    submissionRepairOf(error).field==="result.coverage.q1.evidence[1]");
  const { [diagnosis]: omitted, ...partialChecks } = approve.checks;
  assert.ok(omitted);
  assert.throws(()=>evaluate({...approve,checks:partialChecks}),/INCOMPLETE_MARKDOWN_REVIEW/);
  const cast = structuredClone(approve);
  cast.card.summary = "omitted-id";
  assert.throws(()=>evaluate(cast),error=>error.message==="INVALID_CARD_FACT_REFERENCE" &&
    submissionRepairOf(error).field==="result.card.summary");
  const reordered = {...approve,facts:[approve.facts[1],approve.facts[0]]};
  const checked = evaluate(approve), flipped = evaluate(reordered);
  assert.equal(checked.supported,true);
  assert.deepEqual(checked.review.planCoverage[0].refs,["registered-1"]);
  assert.deepEqual(checked.review.keyFacts[1].refs,["registered-1"]);
  assert.equal(checked.content.card.summary,1);
  assert.equal(checked.content.facts[1].text,firstDecision);
  assert.equal(flipped.content.card.summary,0);
  assert.deepEqual(flipped.content.card.constraints,[1]);
  assert.deepEqual(checked.review.sections.map(section=>section.verdict),["PASS","PASS","PASS"]);
});

test("approval diagnostics preserve an explicitly reported blocker", t=>{
  const {deliverAll,observe,evaluate,approve,revise} = fixture(t);
  deliverAll(); observe(1); observe(5);
  const nested = structuredClone(approve);
  nested.checks[flow].warnings = [{...revise.issues[0],evidence:[selectors.flow]}];
  for (const [mixed,field] of [
    [{...approve,issues:revise.issues},"result.issues"],
    [nested,`result.checks.${flow}.warnings[0].severity`],
  ]) {
    assert.throws(()=>evaluate(mixed),error=>{
      assert.equal(error.message,"INVALID_TASK_RESULT");
      const repair = submissionRepairOf(error);
      assert.equal(repair.field,field);
      assert.match(repair.reason,/Keep any independently supported BLOCKER/);
      assert.match(repair.reason,/decision=revise/);
      return true;
    });
  }
  assert.equal(evaluate(revise).supported,false);
  assert.equal(evaluate(approve).supported,true);
});

test("semantic block candidates are bound to full current receipts and bounded UTF-16 pages",t=>{
  const {draft,page,deliver,deliverAll,observe,evaluate,approve} = fixture(t);
  const complete = page(flow);
  const block = complete.candidates.find(candidate=>candidate.kind==="paragraph");
  assert.ok(block);
  assert.deepEqual(block.evidence,[selectors.flow]);
  assert.deepEqual(complete.candidates.filter(candidate=>candidate.kind==="list-item").length,2);
  assert.ok(page(policy).candidates.some(candidate=>candidate.kind==="table-row"));
  assert.ok(page(diagnosis).candidates.some(candidate=>candidate.kind==="diagram"));
  const emoji = complete.content.indexOf("🧪");
  assert.throws(()=>page(flow,emoji+1,10),/INVALID_OFFSET/);
  assert.equal(page(flow,emoji,1).content,"🧪");
  const partial = page(flow,0,emoji);
  assert.ok(partial.nextOffset);
  assert.ok(!partial.candidates.some(candidate=>candidate.block===block.block));
  deliver(partial);
  const selected = {...approve,facts:[approve.facts[0],{...approve.facts[1],target:{block:block.block}}]};
  observe(1); observe(5);
  assert.throws(()=>evaluate(selected),/MARKDOWN_REVIEW_NOT_DELIVERED/);
  deliverAll(8);
  assert.ok(evaluate(selected).content.facts[1].text.startsWith(firstDecision));
  const noSuchBlock = {...selected,facts:[approve.facts[0],{...approve.facts[1],target:{block:"b"+"f".repeat(24)}}]};
  assert.throws(()=>evaluate(noSuchBlock),/INVALID_MARKDOWN_EXCERPT/);
  const long = {...draft,markdown:draft.markdown+"\n"+'中"\\'.repeat(6000)};
  long.markdownV1 = {...draft.markdownV1,draftHash:hash(long.markdown),
    sections:[...draft.markdownV1.sections.slice(0,2),{...draft.markdownV1.sections[2],end:long.markdown.length}]};
  for (const numbered of [false,true]) {
    const largePage = markdownSectionPage(long,long.markdownV1.draftHash,diagnosis,0,16000,numbered,true,true);
    assert.ok(Buffer.byteLength(JSON.stringify(largePage),"utf8")<=32768);
    assert.ok(largePage.nextOffset);
    assert.ok(!/^[\uDC00-\uDFFF]/u.test(long.markdown.charAt(long.markdownV1.sections[2].from+largePage.nextOffset)));
  }
});

test("semantic visible excerpts exclude hidden markup and retain literal code",t=>{
  const {draft,page,deliverAll,evaluate,revise} = fixture(t);
  deliverAll();
  const target = excerpt=>({...revise,issues:[{...revise.issues[0],target:{chapter:diagnosis,excerpt}}]});
  assert.throws(()=>evaluate(target(hidden)),/INVALID_MARKDOWN_EXCERPT/);
  assert.throws(()=>evaluate(target("A visible sentence. <!-- "+hidden+" -->")),/INVALID_MARKDOWN_EXCERPT/);
  const visible = evaluate(target("A visible sentence."));
  assert.equal(visible.review.sections[0].findings[0].statement,"A visible sentence.");
  const code = page(diagnosis).candidates.find(block=>block.kind==="code");
  assert.ok(code);
  const codeTarget = {...revise,issues:[{...revise.issues[0],target:{block:code.block}}]};
  assert.ok(evaluate(codeTarget).review.sections[0].findings[0].statement.includes(literal));
  const raw = parts[2], from = raw.indexOf("A visible"), to = raw.indexOf("\n",from);
  const hiddenBlock = "b"+hash(JSON.stringify([draft.markdownV1.draftHash,diagnosis,from,to])).slice(0,24);
  assert.ok(!page(diagnosis).candidates.some(block=>block.block===hiddenBlock));
  assert.throws(()=>evaluate({...revise,issues:[{...revise.issues[0],target:{block:hiddenBlock}}]}),/INVALID_MARKDOWN_EXCERPT/);
});

test("semantic candidates mask only closed document front matter",t=>{
  const docMetadata = "metadata hidden only at start";
  const laterText = "This line between ordinary rules is visible.";
  const pieces = [
    "---\ntitle: "+docMetadata+"\n---\n"+parts[0],
    "---\n"+laterText+"\n---\n"+parts[1],
    parts[2],
  ];
  const {deliverAll,evaluate,revise} = fixture(t,{pieces});
  deliverAll();
  const target = (chapter,excerpt)=>({...revise,issues:[{...revise.issues[0],target:{chapter,excerpt}}]});
  assert.throws(()=>evaluate(target(flow,docMetadata)),/INVALID_MARKDOWN_EXCERPT/);
  assert.equal(evaluate(target(policy,laterText)).review.sections[0].findings[0].statement,laterText);
});

test("semantic validation reports a bounded safe batch without cascading from unresolved targets",t=>{
  const {deliverAll,observe,evaluate,approve,revise} = fixture(t);
  deliverAll(); observe(1); observe(5);
  const value = {...revise,issues:Array.from({length:12},(_,index)=>({
    ...revise.issues[0],target:{chapter:flow,excerpt:"unmatched private value "+index},evidence:[{sourceId:"private source"}],
  }))};
  assert.throws(()=>evaluate(value),error=>{
    const diagnostic = submissionRepairOf(error);
    assert.equal(diagnostic.problems.length,6);
    assert.deepEqual(diagnostic.problems.map(problem=>problem.field),
      Array.from({length:6},(_,index)=>`result.issues[${index}].target.excerpt`));
    assert.doesNotMatch(JSON.stringify(diagnostic),/unmatched|private source|evidence\[[0-9]/);
    return true;
  });
  const conflicting = structuredClone(approve);
  conflicting.checks[flow].warnings = [{
    ...revise.issues[0],severity:"WARNING",target:{chapter:policy,excerpt:policyDecision},
  }];
  assert.throws(()=>evaluate(conflicting),/INVALID_REVIEW_LOCATOR/);
});
