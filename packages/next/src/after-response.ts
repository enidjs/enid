/**
 * Work the response must not wait for, kept alive after it (production audit, December 2026).
 *
 * Enid Auth answers an email request at once, the same for every address, and looks the address up
 * and sends the mail afterwards. A promise left running is lost on a serverless host, which may
 * freeze or end the function as soon as the response is sent: the email would never go. Next.js's
 * after() runs it once the response is finished and keeps the function alive for it, within the
 * route's maxDuration (on Vercel, through waitUntil). Outside a request (a test, a script), after()
 * is not available and the work runs as before, unawaited. Its failure is the work's own to report:
 * here it is only kept from becoming an unhandled rejection.
 */
import { after } from "next/server";

export function afterResponse(work: Promise<unknown>, schedule: (task: () => Promise<unknown>) => void = after): void {
  const settled = work.catch(() => undefined);
  try {
    schedule(() => settled);
  } catch {
    void settled;
  }
}
