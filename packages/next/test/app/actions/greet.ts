/** An action loaded through the actions/ convention (BUILD_PLAN M2-3). */
import { z } from "zod";
import { defineAction } from "@enidjs/core";

export const greet = defineAction({
  id: "site.greet",
  description: "Greet someone by name (test)",
  input: z.object({ name: z.string().min(1).max(40) }).strict(),
  requires: "graph.read",
  expose: "anonymous",
  dataClasses: ["public"],
  output: z.object({ greeting: z.string() }).strict(),
  objectives: { p95Ms: 200, errorRate: 0.01 },
  monitor: { input: { name: "Monitor" } },
  run: ({ input }) => ({ greeting: `Hello, ${input.name}.` }),
});
