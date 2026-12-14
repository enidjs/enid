"use client";
/**
 * Enid's error screens: app/error.tsx and app/global-error.tsx re-export these, so a page that
 * breaks shows the site's own design instead of Next's default.
 *
 * - Visitors (production) see a short apology, a reference code (Next's error digest, which the
 *   server log carries too), Try again and Go home. Never the message or stack: a server error's
 *   text can hold paths, ids, or data.
 * - The developer (NODE_ENV === "development" only) sees the Enid developer panel: the error, the
 *   route, the top of the stack, and a prompt to hand to a coding agent such as Claude Code, which
 *   points it at the dev server's MCP (/_next/mcp) and `enid check`. No model is called here.
 *
 * Every value renders as React text (escaped); no HTML from the error ever reaches the page, and no
 * inline style attribute is used (the page's CSP blocks them): the classes come from the site's
 * theme.css, which these screens link themselves, since they replace the page that would have.
 */
import { useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { NAMES, route } from "@enidjs/core/constants";

/** What Next passes an error boundary: `retry` from Next 16.4, `reset` before it. */
export interface EnidErrorProps {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}

const MAX_FRAMES = 6;
/** Frames from React, Next, or other installed packages: shown only when there are no others. */
const LIBRARY_FRAME = /node_modules|next[_/]dist|react-server-dom|react-dom|\(native\)|node:internal/;

/** The parts of a thrown value the screens show, as plain strings. */
export function describeError(error: unknown): { name: string; message: string; digest?: string; frames: string[] } {
  const e = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; message?: unknown; digest?: unknown; stack?: unknown };
  const name = typeof e.name === "string" && e.name ? e.name : "Error";
  const message = typeof e.message === "string" ? e.message : typeof error === "string" ? error : String(error);
  const digest = typeof e.digest === "string" && e.digest ? e.digest : undefined;
  const all = typeof e.stack === "string" ? e.stack.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("at ")) : [];
  // The app's own frames first: those are where the fix goes.
  const own = all.filter((l) => !LIBRARY_FRAME.test(l));
  const frames = (own.length ? own : all).slice(0, MAX_FRAMES);
  return { name, message, ...(digest ? { digest } : {}), frames };
}

/** The prompt the developer panel copies: everything a coding agent needs to find and fix it. */
export function fixPrompt(error: unknown, path: string): string {
  const { name, message, digest, frames } = describeError(error);
  return [
    `Fix this error in my ${NAMES.product} app (built on Next.js).`,
    "",
    `Route: ${path}`,
    name === "Error" ? `Error: ${message}` : `Error: ${name}: ${message}`,
    ...(digest ? [`Digest: ${digest}`] : []),
    ...(frames.length ? ["Stack (top frames):", ...frames.map((f) => `  ${f}`)] : []),
    "",
    `${NAMES.product} writes its own errors as fix instructions: if the message says what was expected and what to change, do that.`,
    "Use the Next.js dev server's MCP endpoint (/_next/mcp: get_errors for the full source-mapped error, compile_route to confirm the fix compiles),",
    `then run \`${NAMES.cli} check\`. Do not weaken a security rule in AGENTS.md to make the error go away.`,
  ].join("\n");
}

const isDevelopment = () => process.env.NODE_ENV === "development";

function ThemeLink() {
  // React hoists it into <head>; from this site, as style-src 'self' allows.
  return <link rel="stylesheet" href={route("theme.css")} precedence="enid" />;
}

function VisitorError({ error, again }: { error: unknown; again?: (() => void) | undefined }) {
  const { digest } = describeError(error);
  return (
    <main className="enid-error">
      <title>Something went wrong</title>
      <ThemeLink />
      <section className="enid-error-card" aria-labelledby="enid-error-title">
        <h1 id="enid-error-title" className="enid-error-title">
          Something went wrong on this page
        </h1>
        <p className="enid-error-text">It didn't load this time. Try again, or go back to the home page.</p>
        <div className="enid-error-actions">
          {again ? (
            <button type="button" className="enid-button enid-variant-primary" onClick={() => again()}>
              Try again
            </button>
          ) : null}
          <a className="enid-button enid-variant-secondary" href="/">
            Go home
          </a>
        </div>
        {digest ? <p className="enid-error-ref">Reference: {digest}</p> : null}
      </section>
    </main>
  );
}

function DeveloperPanel({ error, again }: { error: unknown; again?: (() => void) | undefined }) {
  const path = usePathname() ?? "/";
  const { name, message, digest, frames } = describeError(error);
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  const copy = async () => {
    try {
      // This package does not compile against the DOM types; the browser's clipboard, narrowly typed.
      const clipboard = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } }).navigator?.clipboard;
      if (!clipboard) throw new Error("no clipboard");
      await clipboard.writeText(fixPrompt(error, path));
      setCopied("done");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <main className="enid-error">
      <title>{`Error: ${message.slice(0, 60)}`}</title>
      <ThemeLink />
      <section className="enid-error-card enid-error-dev" aria-labelledby="enid-error-title">
        <p className="enid-error-eyebrow">{NAMES.product} · development</p>
        <h1 id="enid-error-title" className="enid-error-title">
          This page hit an error
        </h1>
        <p className="enid-error-text">
          Visitors see a short apology instead of this panel. Hand the error to your coding agent, or fix it and try again.
        </p>
        <p className="enid-error-label">{name}</p>
        <pre className="enid-error-code">{message}</pre>
        <p className="enid-error-label">Route</p>
        <pre className="enid-error-code">{path}</pre>
        {frames.length ? (
          <>
            <p className="enid-error-label">Stack</p>
            <pre className="enid-error-code">{frames.join("\n")}</pre>
          </>
        ) : null}
        <div className="enid-error-actions">
          <button type="button" className="enid-button enid-variant-primary" onClick={copy}>
            {copied === "done" ? "Copied: paste it into Claude Code" : "Copy prompt for Claude Code"}
          </button>
          {again ? (
            <button type="button" className="enid-button enid-variant-secondary" onClick={() => again()}>
              Try again
            </button>
          ) : null}
        </div>
        {copied === "failed" ? (
          <>
            <p className="enid-error-label">The browser refused the clipboard. Copy this prompt into your coding agent:</p>
            <pre className="enid-error-code">{fixPrompt(error, path)}</pre>
          </>
        ) : null}
        <p className="enid-error-hint">
          Your coding agent can read this error itself: the dev server's MCP endpoint is /_next/mcp (get_errors), and{" "}
          <code>{NAMES.cli} check</code> checks the site against the graph.
          {digest ? ` Digest: ${digest}.` : ""}
        </p>
      </section>
    </main>
  );
}

function Screen({ error, retry, reset }: EnidErrorProps): ReactNode {
  const again = retry ?? reset;
  return isDevelopment() ? <DeveloperPanel error={error} again={again} /> : <VisitorError error={error} again={again} />;
}

/** app/error.tsx: `export { EnidError as default } from "@enidjs/next/errors";` */
export function EnidError(props: EnidErrorProps) {
  return <Screen {...props} />;
}

/** app/global-error.tsx: replaces the root layout, so it brings its own <html> and <body>. */
export function EnidGlobalError(props: EnidErrorProps) {
  return (
    <html lang="en">
      <body>
        <Screen {...props} />
      </body>
    </html>
  );
}
