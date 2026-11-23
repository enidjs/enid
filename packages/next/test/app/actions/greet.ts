/** An action loaded through the actions/ convention (BUILD_PLAN M2-3). */
import { z } from "zod";
import { defineAction } from "@enidjs/core";

export const greet = defineAction({
  id: "site.greet",
  description: "Greet someone by name (test)",
  input: z.object({ name: z.string().min(1).max(40) }),
  requires: "graph.read",
  expose: "anonymous",
  run: ({ input }) => ({ greeting: `Hello, ${input.name}.` }),
});
