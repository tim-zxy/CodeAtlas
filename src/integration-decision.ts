import { z } from "zod";
import type { Citation } from "./tasks.js";

export const integrationAction = z.enum(["ADD_REFERENCE", "ADD_CONTEXT", "ADD_BUSINESS_RULE", "UPDATE_DESIGN_INTENT", "FLAG_CONFLICT", "NO_CHANGE"]);
export const integrationDecision = z.strictObject({
  action: integrationAction,
  reason: z.string().trim().min(1).max(2000),
  // One role per factual claim, in the immutable draft fact order.
  factRoles: z.array(z.enum(["document_claim", "code_behavior", "comparison"])).max(256),
});
export type IntegrationDecision = z.infer<typeof integrationDecision>;

export function checkIntegration(decision:unknown, facts:{ref:number;additionalRefs?:number[]}[], refs:Citation[]) {
  const parsed=integrationDecision.safeParse(decision);
  if(!parsed.success || parsed.data.factRoles.length!==facts.length) throw Error("INTEGRATION_DECISION_REQUIRED");
  const {factRoles,action}=parsed.data;
  for(const [i,fact] of facts.entries()){
    const evidence=[fact.ref,...(fact.additionalRefs??[])].map(index=>refs[index]);
    if(evidence.some(r=>!r)) throw Error("INTEGRATION_FACT_SOURCE_MISMATCH");
    const hasDocument=evidence.some(r=>r.externalSnapshotId),hasCode=evidence.some(r=>!r.externalSnapshotId);
    if((factRoles[i]!=="code_behavior" && !hasDocument) || (factRoles[i]!=="document_claim" && !hasCode))
      throw Error("INTEGRATION_FACT_SOURCE_MISMATCH");
  }
  if(!factRoles.some(role=>role!=="code_behavior") || (action==="FLAG_CONFLICT"&&!factRoles.includes("comparison")))
    throw Error("INTEGRATION_FACT_SOURCE_MISMATCH");
  return parsed.data;
}
