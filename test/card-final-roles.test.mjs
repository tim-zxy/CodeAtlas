import assert from "node:assert/strict";
import test from "node:test";
import { checkCard, publishedCard } from "../dist/knowledge-product.js";
import { submissionRepairOf } from "../dist/public-diagnostic.js";

test("Card roles use the final fact ordering and keep the selected decision excerpt", () => {
  const original = {category:"decision",summary:0,constraints:[5],guidance:[3,4,6]};
  const facts = [
    {text:"A local setting is inherited when the request omits it."},
    {text:"For a finite deadline, set the value explicitly; do not pass the disabled sentinel."},
    {text:"A disabled sentinel removes the deadline."},
  ];
  assert.throws(()=>checkCard(original,facts.length,{submissionRepair:true}), error=>{
    assert.equal(error.message,"INVALID_CARD_FACT_REFERENCE");
    assert.deepEqual(submissionRepairOf(error),{
      field:"result.card.constraints[0]",
      reason:"Choose a zero-based index in the final keyFacts array.",
      start:0,
      end:2,
    });
    return true;
  });
  assert.throws(()=>checkCard(original,facts.length), error=>{
    assert.equal(error.message,"INVALID_CARD_FACT_REFERENCE");
    assert.equal(submissionRepairOf(error),undefined);
    return true;
  });
  const supplied = {...original, summary:1,constraints:[2],guidance:[0]};
  const card = checkCard(supplied,facts.length,{submissionRepair:true});
  const output = publishedCard(card,facts,{
    id:"item",logicalKey:"decision",scopeId:"scope",snapshotId:"snapshot",language:"en-US",title:"Deadline",
  });
  assert.equal(output.summary,facts[1].text);
  assert.deepEqual(output.factIndices,{summary:1,constraints:[2],guidance:[0]});
  assert.throws(()=>checkCard({...supplied,guidance:[0,0]},facts.length,{submissionRepair:true}), error=>{
    assert.equal(submissionRepairOf(error)?.field,"result.card.guidance[1]");
    return true;
  });
});
