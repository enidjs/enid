/** A coded component loaded through the components/ convention (BUILD_PLAN M2-3). */
import { z } from "zod";
import { defineComponent, PlainText } from "@enidjs/core";

export const badge = defineComponent({
  id: "test.badge",
  version: 1,
  props: z.object({ label: PlainText(60) }),
  render: ({ label }) => <span className="enid-badge">{label}</span>,
});
