/** An agent declared through the agents/ convention (BUILD_PLAN M2-3). Declared, not installed. */
import { defineAgent } from "@enidjs/core";

export default defineAgent({
  id: "greeter",
  version: "1.0.0",
  description: "Greets visitors (test).",
  triggers: [{ type: "manual" }],
  capabilities: ["graph.read"],
  autonomy: { start: "L1", max: "L1" },
  limits: { maxTurns: 1, maxToolCalls: 1, maxSeconds: 10, maxConcurrency: 1 },
  egress: [],
});
