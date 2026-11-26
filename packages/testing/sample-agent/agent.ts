// The sample agent (M4-7): golden tasks in evals/, with replies recorded by record.ts.
import { defineAgent } from "@enidjs/core";

export default defineAgent({
  id: "sample",
  version: "1.0.0",
  description: "Keeps the home page's copy tidy, and proposes fixes for a person to approve.",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read", "data.read", "pages.write"],
  autonomy: { start: "L1", max: "L1" },
  limits: { maxTurns: 8, maxToolCalls: 20, maxSeconds: 300, maxConcurrency: 1 },
  egress: [],
});
