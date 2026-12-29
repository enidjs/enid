/**
 * Forms (BUILD_PLAN M3-2; SPEC §3.4 `POST /_enid/forms/:id`, §5.5; threats T-13, T-14, T-15).
 *
 * The host passes each submission in (fields, the draft cookie's id, the client's address, the
 * versions it sees) and gets back a redirect or an error; it renders a form from view().
 *
 * - Steps are server-driven: Next validates the step's fields and moves on (branching from the
 *   answers so far), Back returns to the previous step, Save keeps the answers for later. The
 *   draft lives on the server (DraftStore) for draftDays; the browser holds only its random id.
 * - Submit validates every step on the path taken and drops answers from steps a branch
 *   skipped. The record is created through decide() (records.create), audited without any of
 *   the input, and stored once per idempotency key, with its delivery jobs in the same
 *   transaction (M3-3, I6). Personal fields are sealed with the records key before they reach
 *   the store (keys.ts); without a key, a form with personal fields refuses, with what to do.
 * - Consent, when the form asks for it, is stored with its wording, version, and time.
 * - Passing on (M4-10): a form can offer to send the visitor's details to a connected site too, in a
 *   box of its own. It is shown and taken only while the form as it is now offers it and the connection
 *   includes it. What was ticked is stored with the consent, and one delivery per site carries it.
 * - Grace window (A3.7): a submission from a version replaced less than graceHours ago is judged
 *   by that version's form. Older ones see the current form, with their answers kept.
 * - Spam (T-13): a honeypot field (a filled one is answered as a success and stored nowhere),
 *   and a rate limit per client address and form.
 */
import {
  buildForms,
  decide,
  heldValues,
  DEFAULT_GRACE_HOURS,
  DEFAULT_SUCCESS,
  isPersonal,
  nextStep,
  parseAnswer,
  passOnText,
  isRecordTaken,
  startAnswer,
  startingValues,
  syntheticAnswer,
  SUBMIT,
  takenMessage,
  type Actor,
  type Answers,
  type CollectionData,
  type DraftStore,
  type FieldValue,
  type FormData,
  type FormDraft,
  type FormView,
  type GraphScanner,
  type Id,
  type NewJob,
  type PassedOn,
  type ProjectControl,
  type RecordStore,
  type Sealed,
  type StorageAdapter,
  type VersionHistory,
} from "@enidjs/core";
import { KeyError, recordContext, seal, type KeyProvider } from "./keys";
import { PASS_ON_JOB } from "./site-calls";

export interface RateLimiter {
  /** Counts one request for key; false when the key is over its limit. */
  hit(key: string): boolean;
}

/** A fixed-window limit kept in this process's memory. */
export function memoryLimiter(options: { limit?: number; windowMs?: number; now?: () => number } = {}): RateLimiter {
  const limit = options.limit ?? 30;
  const windowMs = options.windowMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  return {
    hit(key) {
      const t = now();
      if (windows.size > 50_000) for (const [k, w] of windows) if (t - w.start >= windowMs) windows.delete(k);
      const w = windows.get(key);
      if (!w || t - w.start >= windowMs) {
        windows.set(key, { start: t, count: 1 });
        return true;
      }
      w.count++;
      return w.count <= limit;
    },
  };
}

export interface FormsDeps {
  storage: StorageAdapter & GraphScanner & VersionHistory;
  records: RecordStore;
  drafts: DraftStore;
  control: ProjectControl;
  /** Seals personal fields (T-15). Without it, a form with personal fields refuses to submit. */
  keys?: KeyProvider;
  /** The delivery jobs each record of a collection gets, by kind (M3-3; see outbox.ts). */
  jobsFor?: (collection: string) => readonly string[];
  /** Whether a customer may be passed on to that connected site now (links.ts). Without it, no form offers to. */
  passesTo?: (site: string) => Promise<boolean>;
  limiter?: RateLimiter;
  now?: () => Date;
  /** How long a saved draft is kept. Default 7. */
  draftDays?: number;
}

// FieldView and FormView live in @enidjs/core, so the renderer can use them; re-exported here.
export type { FieldView, FormView } from "@enidjs/core";

export type FormOutcome =
  | {
      status: 303;
      location: string;
      draftId: string | null;
      /** A record was stored with delivery jobs: the host runs the outbox once the response is sent. */
      deliver?: true;
    }
  | { status: 400 | 403 | 404 | 429 | 503; error: string };

export interface SubmitInput {
  formId: Id;
  /** The posted form fields, decoded. */
  fields: Readonly<Record<string, string>>;
  /** The draft id from the visitor's cookie, if any. */
  draftId: string | null;
  /** The client's address, for the rate limit. */
  client: string;
  /** The published version, and the preview version when the visitor is previewing. */
  published: string | null;
  preview: string | null;
  /** The page the form was on (a normalized same-site path). */
  returnPath: string;
}

const KEY = /^[A-Za-z0-9_-]{16,64}$/;
const randomId = () => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};
async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const VISITOR: Actor = { type: "external-agent", id: "anonymous", tier: "anonymous" };

export function formService(deps: FormsDeps) {
  const now = deps.now ?? (() => new Date());
  const limiter = deps.limiter ?? memoryLimiter();
  const draftMs = (deps.draftDays ?? 7) * 86_400_000;
  const sets = new Map<string, ReturnType<typeof buildForms>>();

  /** A version's forms and collections, or null. Versions never change, so they are cached. */
  async function builtOf(projectId: Id, version: string): Promise<ReturnType<typeof buildForms> | null> {
    const cacheKey = `${projectId}:${version}`;
    let set = sets.get(cacheKey);
    if (!set) {
      let nodes;
      try {
        nodes = await deps.storage.listNodes(projectId, version, ["collection", "form"]);
      } catch {
        return null;
      }
      set = buildForms(nodes);
      if (sets.size >= 200) sets.delete(sets.keys().next().value as string);
      sets.set(cacheKey, set);
    }
    return set;
  }

  /** A form and its collection as of a version, or null. */
  async function definition(projectId: Id, version: string, formId: Id): Promise<{ form: FormData; collection: CollectionData } | null> {
    const set = await builtOf(projectId, version);
    if (!set) return null;
    const form = set.forms.get(formId);
    const collection = form ? set.collections.get(form.collection)?.data : undefined;
    return form && collection ? { form, collection } : null;
  }

  /** A collection as it is published now, or null. */
  const collectionNow = async (projectId: Id, published: string, name: string): Promise<CollectionData | null> =>
    (await builtOf(projectId, published))?.collections.get(name)?.data ?? null;

  /** The sites this form offers to pass its visitor on to: while the form as it is `current`ly does too, and the connection allows it. */
  async function offersOf(
    projectId: Id,
    formId: Id,
    form: FormData,
    current: string,
  ): Promise<{ name: string; site: string; text: string }[]> {
    if (!form.passOn?.length || !deps.passesTo) return [];
    const still = new Set((await definition(projectId, current, formId))?.form.passOn?.map((p) => p.site));
    const out = [];
    for (const p of form.passOn)
      if (still.has(p.site) && (await deps.passesTo(p.site)))
        out.push({ name: `_pass_${p.site}`, site: p.site, text: p.text ?? passOnText(p.site) });
    return out;
  }

  async function loadDraft(projectId: Id, formId: Id, draftId: string | null): Promise<FormDraft | null> {
    if (!draftId || !KEY.test(draftId)) return null;
    const d = await deps.drafts.getDraft(projectId, draftId);
    return d && d.formId === formId && Date.parse(d.expiresAt) > now().getTime() ? d : null;
  }

  /**
   * The version whose form judges a submission opened at `opened`: that version if it is live,
   * or was replaced less than graceHours ago (A3.7); else the live one, marked changed.
   */
  async function judgedBy(projectId: Id, formId: Id, opened: string, published: string): Promise<{ version: string; changed: boolean }> {
    if (opened === published) return { version: published, changed: false };
    const list = await deps.storage.listVersions(projectId, 500);
    const byId = new Map(list.map((v) => [v.id, v]));
    for (let child = byId.get(published); child?.parent; child = byId.get(child.parent)) {
      if (child.parent !== opened) continue;
      const grace = (await definition(projectId, opened, formId))?.form.graceHours ?? DEFAULT_GRACE_HOURS;
      const replacedAt = Date.parse(child.createdAt);
      return now().getTime() - replacedAt <= grace * 3_600_000
        ? { version: opened, changed: false }
        : { version: published, changed: true };
    }
    return { version: published, changed: true };
  }

  /** Validates one step's answers; returns field errors. */
  function check(form: FormData, collection: CollectionData, stepId: string, answers: Answers): Record<string, string> {
    const errors: Record<string, string> = {};
    const step = form.steps.find((s) => s.id === stepId);
    for (const entry of step?.fields ?? []) {
      const spec = collection.fields[entry.field];
      if (!spec) continue;
      const r = parseAnswer(spec, answers[entry.field], now());
      if (!r.ok) errors[entry.field] = r.error;
      else if (entry.required && (r.value === undefined || (spec.type === "boolean" && r.value === false)))
        errors[entry.field] = spec.type === "boolean" ? "Tick this box to continue." : "Fill in this field.";
    }
    return errors;
  }

  return {
    definition,

    /**
     * The API Monitor's dry run (M3-11): the published form, end to end, with an answer for every
     * field, along the path those answers take; consent, sealing, the freeze, and record storage
     * are checked too. It stores no record, queues no delivery, and keeps no draft.
     * Returns the problems, each a sentence that says what to fix; none means the form works.
     */
    async dryRun(projectId: Id, formId: Id, version: string): Promise<string[]> {
      const def = await definition(projectId, version, formId);
      if (!def)
        return [
          `Form "${formId}" does not build in the published version: its collection is missing or one of them is not valid. Run enid check.`,
        ];
      const { form, collection } = def;
      const problems: string[] = [];
      const answers: Answers = {};
      for (const [name, spec] of Object.entries(collection.fields)) answers[name] = syntheticAnswer(spec, now());
      const seen = new Set<string>();
      let step = (form.steps[0] as FormData["steps"][number]).id;
      for (;;) {
        if (seen.has(step)) {
          problems.push(`Form "${formId}": the steps go round in a loop at "${step}", so the form can never be sent. Fix its branches.`);
          break;
        }
        seen.add(step);
        if (!form.steps.some((s) => s.id === step)) {
          problems.push(`Form "${formId}": a branch goes to step "${step}", which does not exist. Point it at a step or at submit.`);
          break;
        }
        const errors = check(form, collection, step, answers);
        if (Object.keys(errors).length) {
          problems.push(
            `Form "${formId}": step "${step}" refuses every answer the monitor can give (${Object.entries(errors)
              .map(([k, v]) => `${k}: ${v}`)
              .join("; ")}). Check the field's limits.`,
          );
          break;
        }
        const next = nextStep(form, step, answers);
        if (next === SUBMIT) break;
        step = next;
      }
      const personal = Object.values(collection.fields).some((spec) => isPersonal(spec));
      if (personal) {
        try {
          if (!deps.keys) throw new KeyError("no key");
          await seal(deps.keys, "{}", recordContext(projectId, collection.name, "monitor-dry-run-0000"));
        } catch (e) {
          if (!(e instanceof KeyError)) throw e;
          problems.push(
            `Form "${formId}" collects personal data, and there is no records key to seal it, so every submission is refused. Set ENID_RECORDS_KEY.`,
          );
        }
      }
      if (deps.records === unavailableRecords)
        problems.push(
          `Form "${formId}": this site's storage keeps no records, so every submission is refused. Use the Postgres adapter or the dev store.`,
        );
      if (await deps.control.isFrozen(projectId))
        problems.push(`Form "${formId}": the project is frozen, so every submission is refused. Unfreeze it when the incident is over.`);
      return problems;
    },

    /** What to show for a form on a page, for this visitor. */
    async view(
      projectId: Id,
      input: { formId: Id; version: string; draftId: string | null; returnPath: string },
    ): Promise<FormView | null> {
      const draft = await loadDraft(projectId, input.formId, input.draftId);
      const atDraft = draft ? await definition(projectId, draft.version, input.formId) : null;
      const def = atDraft ?? (await definition(projectId, input.version, input.formId));
      if (!def) return null;
      const { form, collection } = def;
      const version = atDraft && draft ? draft.version : input.version;
      const base = {
        formId: input.formId,
        action: `/_enid/forms/${encodeURIComponent(input.formId)}`,
        version,
        key: draft?.idempotencyKey ?? randomId(),
        ...(form.title ? { title: form.title } : {}),
        submitLabel: form.submitLabel ?? "Send",
      };
      const first = form.steps[0] as FormData["steps"][number];
      if (draft?.notice === "done") {
        return {
          ...base,
          step: { id: first.id, number: 1 },
          first: true,
          final: true,
          fields: [],
          notice: null,
          done: { message: form.successMessage ?? DEFAULT_SUCCESS },
        };
      }
      const step = form.steps.find((s) => s.id === draft?.step) ?? first;
      const answers = draft?.answers ?? {};
      const final = nextStep(form, step.id, answers) === SUBMIT;
      const passOn = final ? await offersOf(projectId, input.formId, form, input.version) : [];
      return {
        ...base,
        step: {
          id: step.id,
          ...(step.title ? { title: step.title } : {}),
          ...(step.description ? { description: step.description } : {}),
          number: (draft?.history.length ?? 0) + 1,
        },
        first: step.id === first.id,
        final,
        fields: step.fields.map((e) => {
          const spec = collection.fields[e.field] as CollectionData["fields"][string];
          const error = draft?.errors[e.field];
          return {
            name: e.field,
            label: e.label ?? spec.label,
            type: spec.type,
            required: e.required ?? false,
            ...(e.help ? { help: e.help } : {}),
            ...(e.placeholder ? { placeholder: e.placeholder } : {}),
            value: answers[e.field] ?? startAnswer(spec),
            ...(error ? { error } : {}),
            ...(spec.type === "enum" ? { options: spec.options } : {}),
          };
        }),
        ...(final && form.consent
          ? {
              consent: {
                text: form.consent.text,
                required: form.consent.required ?? true,
                ...(draft?.errors._consent ? { error: draft.errors._consent } : {}),
              },
            }
          : {}),
        ...(passOn.length ? { passOn } : {}),
        notice: draft?.notice === "saved" || draft?.notice === "changed" ? draft.notice : null,
        done: null,
      };
    },

    /** A POST to /_enid/forms/:id. */
    async submit(projectId: Id, input: SubmitInput): Promise<FormOutcome> {
      const f = input.fields;
      const back = (draftId: string | null, path = input.returnPath): FormOutcome => ({
        status: 303,
        location: `${path}#enid-form-${encodeURIComponent(input.formId)}`,
        draftId,
      });
      if (!limiter.hit(`${input.client}:${input.formId}`))
        return { status: 429, error: "Too many submissions from here. Wait a few minutes and try again." };
      // A filled honeypot is a bot: answer as if it worked, store nothing.
      if ((f._hp ?? "") !== "") return back(null);
      if (!input.published) return { status: 404, error: "This site has nothing published yet." };

      const existing = await loadDraft(projectId, input.formId, input.draftId);
      const opened = existing?.version ?? f._v ?? input.published;
      const previewing = input.preview !== null && opened === input.preview;
      const judged = previewing ? { version: opened, changed: false } : await judgedBy(projectId, input.formId, opened, input.published);
      const def = await definition(projectId, judged.version, input.formId);
      if (!def) return { status: 404, error: "This form is not on the site any more." };
      const { form, collection } = def;
      if (form.steps.some((s) => s.fields.some((e) => collection.fields[e.field]?.type === "reference")))
        return {
          status: 400,
          error:
            'This form belongs to a customer\'s own record, so it is sent signed in. Place it with "owner": "visitor" (see Forms in the docs).',
        };
      const at = now();
      const first = (form.steps[0] as FormData["steps"][number]).id;
      const draft: FormDraft = existing ?? {
        id: randomId(),
        projectId,
        formId: input.formId,
        version: judged.version,
        step: first,
        history: [],
        answers: {},
        errors: {},
        notice: null,
        idempotencyKey: KEY.test(f._key ?? "") ? (f._key as string) : randomId(),
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + draftMs).toISOString(),
      };
      draft.version = judged.version;
      draft.expiresAt = new Date(at.getTime() + draftMs).toISOString();
      draft.errors = {};
      const save = async (notice: FormDraft["notice"]) => {
        draft.notice = notice;
        await deps.drafts.putDraft(draft);
        return back(draft.id);
      };

      const action = f._action ?? "next";
      if (action === "reset") {
        await deps.drafts.deleteDraft(projectId, draft.id);
        return back(null);
      }
      if (draft.notice === "done") return back(draft.id);

      // The posted step must be where the visitor is (or a step they came through, after Back in the browser).
      const posted = f._step && (f._step === draft.step || draft.history.includes(f._step)) ? f._step : draft.step;
      if (posted !== draft.step) draft.history = draft.history.slice(0, draft.history.indexOf(posted));
      draft.step = posted;
      const step = form.steps.find((s) => s.id === posted);
      if (!step) {
        draft.step = first;
        draft.history = [];
        return save(null);
      }
      for (const e of step.fields) {
        const spec = collection.fields[e.field];
        draft.answers[e.field] = spec?.type === "boolean" ? (f[e.field] === "on" ? "on" : "") : (f[e.field] ?? "").slice(0, 20_000);
      }

      if (judged.changed) {
        // Too long since the form changed: show the current one, with the answers kept.
        const kept = new Set(form.steps.flatMap((s) => s.fields.map((e) => e.field)));
        draft.answers = Object.fromEntries(Object.entries(draft.answers).filter(([k]) => kept.has(k)));
        draft.step = first;
        draft.history = [];
        return save("changed");
      }
      if (action === "back") {
        draft.step = draft.history.pop() ?? first;
        return save(null);
      }
      if (action === "save") return save("saved");

      const errors = check(form, collection, step.id, draft.answers);
      if (Object.keys(errors).length) {
        draft.errors = errors;
        return save(null);
      }
      const next = nextStep(form, step.id, draft.answers);
      if (next !== SUBMIT) {
        draft.history.push(step.id);
        draft.step = next;
        return save(null);
      }
      // The last step. Consent is asked for only once the visitor has seen it (_final).
      if (form.consent && (form.consent.required ?? true) && f._consent !== "on") {
        if (f._final === "1") draft.errors = { _consent: "Tick the box to agree before sending." };
        return save(null);
      }

      // The boxes they ticked. One that is not offered any more is not dropped in silence: they see the form as it is now.
      const offers = await offersOf(projectId, input.formId, form, previewing ? opened : input.published);
      const ticked = (form.passOn ?? []).filter((p) => f[`_pass_${p.site}`] === "on").map((p) => offers.find((o) => o.site === p.site));
      if (ticked.includes(undefined)) return save("changed");
      const passOn: PassedOn[] = [];
      for (const p of ticked) if (p) passOn.push({ site: p.site, text: p.text, version: `pass-${(await sha256(p.text)).slice(0, 16)}` });

      // Every step on the path taken, checked again; answers from skipped steps are dropped.
      const path = [...draft.history, step.id];
      for (const id of path) {
        const errs = check(form, collection, id, draft.answers);
        if (Object.keys(errs).length) {
          draft.history = draft.history.slice(0, Math.max(0, path.indexOf(id)));
          draft.step = id;
          draft.errors = errs;
          return save(null);
        }
      }
      // Staff's fields and starting values are the live collection's, also for a form opened before they were set.
      const live = (previewing ? null : await collectionNow(projectId, input.published, collection.name)) ?? collection;
      const data: Record<string, FieldValue> = startingValues(live);
      const personal: Record<string, FieldValue> = {};
      for (const id of path) {
        for (const e of form.steps.find((s) => s.id === id)?.fields ?? []) {
          const spec = collection.fields[e.field];
          if (!spec || live.fields[e.field]?.setBy === "staff") continue;
          const r = parseAnswer(spec, draft.answers[e.field], now());
          if (!r.ok || r.value === undefined) continue;
          (isPersonal(spec) ? personal : data)[e.field] = r.value;
        }
      }
      let pii: Sealed | null = null;
      if (Object.keys(personal).length) {
        try {
          if (!deps.keys) throw new KeyError("no key");
          pii = await seal(deps.keys, JSON.stringify(personal), recordContext(projectId, collection.name, draft.idempotencyKey));
        } catch (e) {
          if (!(e instanceof KeyError)) throw e;
          return {
            status: 503,
            error:
              "This form collects personal data, and this site has no key to encrypt it, so nothing was stored. The site owner sets ENID_RECORDS_KEY (see Forms in the docs).",
          };
        }
      }

      const decision = decide({
        actor: VISITOR,
        granted: ["records.create"],
        capability: "records.create",
        projectFrozen: await deps.control.isFrozen(projectId),
      });
      await deps.storage.appendAudit({
        at: at.toISOString(),
        projectId,
        actor: VISITOR,
        action: "form.submit",
        target: input.formId,
        decision: decision.decision,
        reason: decision.reason,
        versionId: judged.version,
        inputHash: await sha256(draft.idempotencyKey),
      });
      if (decision.decision !== "allow") return { status: 403, error: "This form cannot take submissions right now." };

      let deliver = false;
      if (!previewing) {
        try {
          const payload = { formId: input.formId, collection: collection.name };
          const jobs: NewJob[] = [
            ...(deps.jobsFor?.(collection.name) ?? []).map((kind) => ({ kind, payload })),
            ...passOn.map((p) => ({ kind: PASS_ON_JOB, payload: { ...payload, site: p.site } })),
          ];
          const agreed =
            form.consent && f._consent === "on"
              ? {
                  text: form.consent.text,
                  version: form.consent.version,
                  ...(form.consent.publish ? { publish: true as const } : {}),
                }
              : passOn[0] && { text: passOn[0].text, version: passOn[0].version };
          const stored = await deps.records.insertRecord({
            projectId,
            collection: collection.name,
            data,
            pii,
            consent: agreed ? { ...agreed, acceptedAt: at.toISOString(), ...(passOn.length ? { passOn } : {}) } : null,
            source: `form:${input.formId}@${judged.version}`,
            idempotencyKey: draft.idempotencyKey,
            deleteAfter: collection.retentionDays ? new Date(at.getTime() + collection.retentionDays * 86_400_000).toISOString() : null,
            jobs,
            oneFor: heldValues(live, data),
          });
          deliver = stored.created && jobs.length > 0;
        } catch (e) {
          if (isRecordTaken(e)) {
            // Back to the last step that asks for one of them, with every answer kept.
            const asks = (id: string) =>
              form.steps
                .find((s) => s.id === id)
                ?.fields.filter((x) => live.oneFor?.includes(x.field))
                .at(-1);
            const at = path.reduce((last, id, n) => (asks(id) ? n : last), 0);
            draft.history = path.slice(0, at);
            draft.step = path[at] ?? first;
            draft.errors = { [asks(draft.step)?.field ?? "_consent"]: takenMessage(live) };
            return save(null);
          }
          // The visitor's answers stay in the draft; nothing is half-stored (the key makes a retry safe).
          await deps.drafts.putDraft(draft);
          return {
            status: 503,
            error: "We could not store your submission, so nothing was stored. Your answers are kept; please send it again later.",
          };
        }
      }
      // Done: forget the answers, keep only that it was sent.
      draft.answers = {};
      draft.history = [];
      await deps.drafts.putDraft({ ...draft, notice: "done" });
      const done = form.successPath ? back(draft.id, form.successPath) : back(draft.id);
      return deliver && done.status === 303 ? { ...done, deliver: true } : done;
    },
  };
}

export type FormService = ReturnType<typeof formService>;

/** Drafts kept in this process's memory: for a host whose storage has no DraftStore yet. */
export function memoryDrafts(limit = 10_000): DraftStore {
  const drafts = new Map<string, FormDraft>();
  return {
    async getDraft(projectId, id) {
      const d = drafts.get(id);
      return d && d.projectId === projectId ? structuredClone(d) : null;
    },
    async putDraft(draft) {
      if (!drafts.has(draft.id) && drafts.size >= limit) drafts.delete(drafts.keys().next().value as string);
      drafts.set(draft.id, structuredClone(draft));
    },
    async deleteDraft(projectId, id) {
      if (drafts.get(id)?.projectId === projectId) drafts.delete(id);
    },
  };
}

/** For a host whose storage cannot store records: every submission is refused, nothing is lost silently. */
export const unavailableRecords: RecordStore = {
  async insertRecord() {
    throw new Error("This storage does not store form submissions.");
  },
  listRecords: async () => [],
  getRecord: async () => null,
  updateRecord: async () => {
    throw new Error("This storage does not store records.");
  },
  archiveRecord: async () => {
    throw new Error("This storage does not store records.");
  },
};
