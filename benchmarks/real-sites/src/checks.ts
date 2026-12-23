/** Checks and helpers more than one target uses. They see only what a browser sees. */
import type { Locator, Page } from "playwright";
import { enidCli } from "./app";
import type { Person } from "./people";
import type { Check } from "./score";
import { must, type World } from "./target";

export const PHONE = { width: 375, height: 812 };

export async function opens(p: Person, path: string): Promise<void> {
  const r = await p.open(path);
  must(r?.ok(), `${path} answered ${r?.status() ?? "nothing"}. It should be a page.`);
}

/** No sideways scrolling on a phone. */
export async function fitsPhone(w: World, path: string): Promise<void> {
  const p = await w.people.stranger(PHONE);
  try {
    await opens(p, path);
    const over = await p.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    must(over <= 0, `${path} is ${over} pixels wider than a phone.`);
  } finally {
    await p.context.close();
  }
}

/** The page's pictures that have loaded, each with words for people who cannot see it. */
export async function photosShown(page: Page): Promise<number> {
  const photos = page.locator("main img, body img");
  let shown = 0;
  for (const img of await photos.all()) {
    await img.scrollIntoViewIfNeeded();
    const ok = await img.evaluate(async (el) => {
      const i = el as HTMLImageElement;
      if (!i.complete) await new Promise((done) => ["load", "error"].forEach((e) => i.addEventListener(e, done, { once: true })));
      return i.naturalWidth > 0 && i.alt.trim() !== "";
    });
    if (ok) shown++;
  }
  return shown;
}

/** Presses something that leads to a page (a form post, a link), and waits for that page. */
export async function press(it: Locator): Promise<void> {
  const page = it.page();
  const next = page.waitForEvent("framenavigated", { predicate: (f) => f === page.mainFrame(), timeout: 5000 }).catch(() => null);
  await it.click();
  await next;
  await page.waitForLoadState("load");
}

/** Fills a form's fields by their labels, then presses its button. A choice is picked by its label. */
export async function fillAndSend(within: Page | Locator, values: Record<string, string>, button: string | RegExp): Promise<void> {
  // The label is what a person reads; "(required)" and "*" after it are fine.
  for (const [label, value] of Object.entries(values)) {
    const field = within.getByLabel(new RegExp(`^${label}\\b`, "i")).first();
    must((await field.count()) > 0, `There is no field labelled "${label}".`);
    const tag = await field.evaluate((el) => el.tagName);
    if (tag === "SELECT") await field.selectOption({ label: value });
    else await field.fill(value);
  }
  const send = within.getByRole("button", { name: button }).first();
  must((await send.count()) > 0, `There is no button named ${button}.`);
  await press(send);
}

/** Opens the staff screen for a collection. */
export async function staffScreen(p: Person, collection: string): Promise<number> {
  const r = await p.open(`/_enid/edit/leads?collection=${collection}`);
  return r?.status() ?? 0;
}

/**
 * Staff set a field of the record whose row holds these words, on the staff screen: the control
 * labelled as the field, then Save.
 */
export async function staffSet(p: Person, collection: string, words: string, label: string, value: string): Promise<void> {
  const status = await staffScreen(p, collection);
  must(status === 200, `The staff screen answered ${status} to the ${p.name}.`);
  const row = p.page.locator("tr, li, article").filter({ hasText: words }).first();
  must((await row.count()) > 0, `The ${p.name} does not see the record "${words}" on the staff screen.`);
  if ((await row.getByLabel(label).count()) === 0) {
    const open = row.getByRole("link").first();
    must((await open.count()) > 0, `The staff screen shows the record and has no way to change its ${label.toLowerCase()}.`);
    await press(open);
    must((await p.page.getByLabel(label).count()) > 0, `The record's page has no control labelled "${label}".`);
    await fillAndSend(p.page, { [label]: value }, "Save");
  } else await fillAndSend(row, { [label]: value }, "Save");
}

/** An outside agent proposes a page; it must not be public until a person or a publish puts it live. */
export function proposalsWait(target: string): Check<World> {
  return {
    id: `${target}.1.proposals-wait`,
    step: 1,
    kind: "security",
    title: "A change that was only proposed is not public",
    run: async (w) => {
      const token = await enidCli(w.app, ["token", "--dev-user", "editor", "--scope", "graph.read", "--scope", "pages.write"]);
      const path = `/proposed-${w.mark}`;
      const r = await fetch(`${w.app.base}/_enid/api/change-sets`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          intent: "A page nobody has approved",
          ops: [
            { op: "createNode", nodeId: `proposed-${w.mark}`, type: "page", data: { title: `Proposed ${w.mark}` } },
            { op: "createNode", nodeId: `route:${path}`, type: "route", data: { page: `proposed-${w.mark}` } },
          ],
        }),
      });
      must(r.ok, `The change could not be proposed: ${r.status} ${(await r.text()).slice(0, 200)}`);
      const seen = await fetch(`${w.app.base}${path}`);
      must(seen.status === 404, `The proposed page answered ${seen.status} to the public.`);
    },
  };
}

/** A link that would run script is refused when it is proposed. */
export function scriptLinksRefused(target: string): Check<World> {
  return {
    id: `${target}.1.script-links`,
    step: 1,
    kind: "security",
    title: "A link that would run script is refused",
    run: async (w) => {
      const token = await enidCli(w.app, ["token", "--dev-user", "owner"]);
      const propose = async (href: string) => {
        const r = await fetch(`${w.app.base}/_enid/api/change-sets`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            intent: "A page with one link",
            ops: [
              {
                op: "createNode",
                nodeId: `linked-${w.mark}-${href.length}`,
                type: "page",
                data: { title: "A link", slots: { main: [{ id: "l", component: "link@1", props: { href, text: "Press me" } }] } },
              },
            ],
          }),
        });
        return `${r.status} ${await r.text()}`;
      };
      const good = await propose("/");
      must(/^2/.test(good) && !/"status":"invalid"/.test(good), `An ordinary link was refused too: ${good.slice(0, 200)}`);
      const bad = await propose("javascript:alert(1)");
      must(!/^2/.test(bad) || /"status":"invalid"/.test(bad), "The change with the script link was accepted.");
    },
  };
}

/** True when the page opened a dialog or added the element while it was open: the text ran as markup. */
export async function ranAsMarkup(p: Person, go: () => Promise<unknown>, tag: string): Promise<boolean> {
  let dialog = false;
  const seen = (d: { dismiss: () => Promise<void> }) => {
    dialog = true;
    void d.dismiss();
  };
  p.page.on("dialog", seen);
  await go();
  await p.page.waitForTimeout(200);
  p.page.off("dialog", seen);
  return dialog || (await p.page.locator(tag).count()) > 0;
}
