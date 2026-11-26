/**
 * A fake model transport for tests and offline evals: no network, no cost. It answers with what
 * the test scripts, and records every request so a test can check what would have been sent.
 */
import { ProviderError, type ModelTransport, type ProviderRequest, type ProviderResponse } from "./gateway";

export interface FakeTransport extends ModelTransport {
  /** Every request, in order. */
  readonly requests: ProviderRequest[];
}

/** A reply: what the model says to a request. Throw a ProviderError to fail the call. */
export type FakeReply = (request: ProviderRequest, index: number) => ProviderResponse | Promise<ProviderResponse>;

export function fakeTransport(reply: FakeReply): FakeTransport {
  const requests: ProviderRequest[] = [];
  return {
    requests,
    async send(request) {
      requests.push(structuredClone(request));
      return reply(request, requests.length - 1);
    },
  };
}

/** A plain text answer with the given usage. */
export const textReply = (text: string, inputTokens = 100, outputTokens = 20): ProviderResponse => ({
  text,
  toolUses: [],
  stop: "end",
  usage: { inputTokens, outputTokens },
  raw: [{ type: "text", text }],
});

/** A provider that is down: every call is answered 503, which is never billed. */
export const downTransport = (): FakeTransport =>
  fakeTransport(() => Promise.reject(new ProviderError("503 Service Unavailable", undefined, "no")));
