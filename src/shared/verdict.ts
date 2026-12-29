// A review's answer as data: the schema both runners are held to, and the one check of what came back.
import type { Verdict } from "./types";

const text = { type: "string" };
// codex takes only a schema with every field required and no others.
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
export const VERDICT_SCHEMA = object({
  verdict: { type: "string", enum: ["approve", "reject"] }, commit: text,
  findings: { type: "array", items: object({ file: text, case: text, decision: { type: ["string", "null"] } }) },
});

export const VERDICT_NOTE = "This replaces the report format above: your final answer is only a verdict as JSON, with no text around it, and what others must read goes in the findings. verdict is approve or reject; commit is the full hash of the commit you reviewed, the one checked out here when you started (git rev-parse HEAD, before anything else); findings lists what is wrong, each with the file, case (the situation in which it goes wrong and what happens) and decision (the settled decision it breaks, or null). A reject needs at least one finding.";

const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";
const keys = (o: any, want: string) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join() === want;

// head: the commit the job started from, as its agent reports it. A string says why the answer is no verdict.
export function checkVerdict(answer: string | null, head: string | null): Verdict | string {
  let v: any;
  try { v = JSON.parse(answer ?? ""); } catch { return "the answer is not JSON"; }
  if (!keys(v, "commit,findings,verdict") || !["approve", "reject"].includes(v.verdict) || !Array.isArray(v.findings)
    || !v.findings.every((f: any) => keys(f, "case,decision,file") && typeof f.file === "string" && typeof f.case === "string" && (f.decision === null || typeof f.decision === "string")))
    return "the answer does not match the verdict's shape";
  if (!head) return "the agent reported no commit for the job";
  if (v.commit !== head) return `it names commit ${String(v.commit).slice(0, 60)}, not ${head}, the one checked out`;
  if (v.verdict === "reject" && !v.findings.some((f: any) => filled(f.file) && filled(f.case))) return "a reject without a finding that names a file and a case";
  return v;
}
