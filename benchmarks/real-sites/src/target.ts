/** What a target is, and what its checks can use. */
import assert from "node:assert/strict";
import type { RunningApp, Template } from "./app";
import type { Builder } from "./builder";
import type { People } from "./people";
import type { Check } from "./score";

export interface World {
  app: RunningApp;
  people: People;
  /** Different on every run, so a check finds its own words and no others. */
  mark: string;
}

export interface Target {
  name: string;
  /** The template the reference build starts from. */
  template: Template;
  steps: { title: string; build: (b: Builder) => Promise<void> }[];
  checks: Check<World>[];
}

export { assert };

/** Fails with a sentence a person can act on. */
export function must(ok: unknown, otherwise: string): asserts ok {
  if (!ok) throw new Error(otherwise);
}
