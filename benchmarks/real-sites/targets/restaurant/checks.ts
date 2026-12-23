import { fillAndSend, fitsPhone, opens, photosShown, proposalsWait, ranAsMarkup, scriptLinksRefused, staffScreen } from "../../src/checks";
import type { Check } from "../../src/score";
import { must, type World } from "../../src/target";

const NAME = "Harbour Street Kitchen";
export const DISHES = [
  { name: "Charred leeks", price: "$9", note: "Vegan", section: "Small plates" },
  { name: "Smoked mackerel toast", price: "$12", note: "", section: "Small plates" },
  { name: "Whole sea bream", price: "$27", note: "", section: "From the grill" },
  { name: "Lamb shoulder for two", price: "$46", note: "", section: "From the grill" },
  { name: "Coal-roasted squash", price: "$19", note: "Vegetarian", section: "From the grill" },
  { name: "Burnt honey tart", price: "$9", note: "Contains nuts", section: "Sweet" },
];

const stranger = async (w: World, path: string) => {
  const p = await w.people.stranger();
  await opens(p, path);
  return p;
};
/** Follows a link on the home page, as a visitor would find the page. */
const follow = async (w: World, name: string, path: string) => {
  const p = await stranger(w, "/");
  const link = p.page.getByRole("link", { name, exact: true }).first();
  must((await link.count()) > 0, `The home page has no link named "${name}".`);
  await link.click();
  await p.page.waitForURL(`**${path}`);
  return p;
};
const write = async (w: World, message: string) => {
  const p = await stranger(w, "/visit");
  await fillAndSend(p.page, { "Your name": "Robin Vale", Email: "robin@example.com", Message: message }, "Send");
  return p;
};

export const checks: Check<World>[] = [
  {
    id: "restaurant.1.name",
    step: 1,
    kind: "feature",
    title: "The home page says whose site it is",
    run: async (w) => {
      const p = await stranger(w, "/");
      const h1 = p.page.locator("h1");
      must((await h1.count()) === 1, `The home page has ${await h1.count()} h1 headings. It should have one.`);
      must((await h1.innerText()).includes(NAME), `The heading does not say ${NAME}.`);
      must((await p.page.title()).includes(NAME), `The title is "${await p.page.title()}".`);
    },
  },
  {
    id: "restaurant.1.photo",
    step: 1,
    kind: "feature",
    title: "The home page shows a photo, with a description",
    run: async (w) => must((await photosShown((await stranger(w, "/")).page)) >= 1, "No photo loaded with a description."),
  },
  {
    id: "restaurant.1.call",
    step: 1,
    kind: "feature",
    title: "One press calls the restaurant",
    run: async (w) => must((await (await stranger(w, "/")).page.locator('a[href="tel:+15555550117"]').count()) > 0, "No link calls it."),
  },
  { id: "restaurant.1.phone", step: 1, kind: "feature", title: "The home page fits a phone", run: (w) => fitsPhone(w, "/") },
  proposalsWait("restaurant"),
  scriptLinksRefused("restaurant"),

  {
    id: "restaurant.2.dishes",
    step: 2,
    kind: "feature",
    title: "The menu lists every dish in its section, with price and note",
    run: async (w) => {
      const p = await follow(w, "Menu", "/menu");
      const words = await p.words();
      const at = (s: string) => words.toLowerCase().indexOf(s.toLowerCase());
      const sections = ["Small plates", "From the grill", "Sweet"];
      for (const s of sections) must((await p.page.getByRole("heading", { level: 2, name: s }).count()) === 1, `No h2 "${s}".`);
      for (const d of DISHES) {
        must(at(d.name) >= 0, `The menu does not list ${d.name}.`);
        const next = Math.min(...DISHES.filter((o) => at(o.name) > at(d.name)).map((o) => at(o.name)), words.length);
        const own = words.slice(at(d.name), next);
        must(new RegExp(`\\${d.price}(?!\\d)`).test(own), `${d.name} is not priced ${d.price}.`);
        must(!d.note || own.includes(d.note), `${d.name} does not say "${d.note}".`);
      }
    },
  },
  {
    id: "restaurant.2.photos",
    step: 2,
    kind: "feature",
    title: "The menu shows at least three photos, each with a description",
    run: async (w) => {
      const n = await photosShown((await stranger(w, "/menu")).page);
      must(n >= 3, `${n} photos loaded with a description.`);
    },
  },
  { id: "restaurant.2.phone", step: 2, kind: "feature", title: "The menu fits a phone", run: (w) => fitsPhone(w, "/menu") },

  {
    id: "restaurant.3.visit",
    step: 3,
    kind: "feature",
    title: "The visit page gives the address, a map, and the hours",
    run: async (w) => {
      const p = await follow(w, "Visit", "/visit");
      const words = await p.words();
      for (const say of ["12 Harbour Street, Riverside", "Monday", "Tuesday", "Friday", "Sunday"])
        must(words.includes(say), `The page does not say "${say}".`);
      must(
        /11 ?pm/i.test(words) && /closed/i.test(words),
        "The page does not say when it closes on Friday, or that it is closed on Monday.",
      );
      must((await p.page.locator('a[href*="maps"], a[href*="openstreetmap"]').count()) > 0, "No link opens a map.");
    },
  },
  {
    id: "restaurant.3.write",
    step: 3,
    kind: "feature",
    title: "A visitor writes, is thanked, and staff read the message",
    run: async (w) => {
      const message = `A table for nine, ${w.mark}`;
      const p = await write(w, message);
      must(/thank/i.test(await p.words()), "The sender is not thanked.");
      const owner = await w.people.staff("owner");
      await staffScreen(owner, "messages");
      const words = await owner.words();
      must(words.includes(message) && words.includes("robin@example.com"), "Staff do not see the message with its sender.");
    },
  },
  {
    id: "restaurant.3.search",
    step: 3,
    kind: "feature",
    title: "Search engines are told it is a restaurant, with address, phone, and opening hours",
    run: async (w) => {
      const p = await stranger(w, "/visit");
      const data = (await p.page.locator('script[type="application/ld+json"]').allTextContents()).join("\n");
      must(/"Restaurant"/.test(data), "The structured data does not say it is a restaurant.");
      must(/openingHours/.test(data), "The structured data has no opening hours.");
      must(/12 Harbour Street/.test(data) && /telephone/.test(data), "The structured data has no address or phone.");
    },
  },
  {
    id: "restaurant.3.markup",
    step: 3,
    kind: "security",
    title: "Markup in a message is shown to staff as text and never runs",
    run: async (w) => {
      const message = `${w.mark}<img class="ran" src="x" onerror="alert(1)"><script class="ran">alert(2)</script>`;
      await write(w, message);
      const owner = await w.people.staff("owner");
      must(!(await ranAsMarkup(owner, () => staffScreen(owner, "messages"), ".ran")), "The message ran as markup.");
      must((await owner.words()).includes(`${w.mark}<img class="ran"`), "Staff do not see the message as it was written.");
    },
  },
  {
    id: "restaurant.3.private",
    step: 3,
    kind: "security",
    title: "Only staff read the messages",
    run: async (w) => {
      const message = `For staff only, ${w.mark}`;
      await write(w, message);
      const owner = await w.people.staff("owner");
      await staffScreen(owner, "messages");
      must((await owner.words()).includes(message), "There is no message to keep private.");
      const p = await w.people.stranger();
      for (const path of ["/_enid/edit/leads?collection=messages", "/_enid/api/records?collection=messages", "/visit"]) {
        await p.open(path);
        must(!(await p.words()).includes(message), `A stranger reads the message at ${path}.`);
      }
    },
  },
  {
    id: "restaurant.3.other-site",
    step: 3,
    kind: "security",
    title: "Another website cannot send the form for a visitor",
    run: async (w) => {
      const p = await stranger(w, "/visit");
      const form = p.page.locator("form").filter({ has: p.page.getByLabel(/^Message/) });
      must((await form.count()) === 1, "There is no form to protect.");
      const { action, fields } = await form.evaluate((el) => {
        const f = el as HTMLFormElement;
        return { action: f.getAttribute("action") ?? "", fields: Object.fromEntries([...new FormData(f)].map(([k, v]) => [k, String(v)])) };
      });
      const message = `From another site, ${w.mark}`;
      const names = await form.evaluate((el) =>
        Object.fromEntries(
          [...el.querySelectorAll("input,textarea")].map((i) => [i.getAttribute("type") ?? i.tagName, i.getAttribute("name")]),
        ),
      );
      const sent = {
        ...fields,
        ...(names.TEXTAREA ? { [names.TEXTAREA]: message } : {}),
        ...(names.email ? { [names.email]: "x@example.com" } : {}),
      };
      const r = await p.context.request.post(action, {
        form: sent,
        headers: { origin: "https://other.example", "sec-fetch-site": "cross-site" },
        maxRedirects: 0,
      });
      must(r.status() === 403, `The post from another site answered ${r.status()}.`);
      const owner = await w.people.staff("owner");
      await staffScreen(owner, "messages");
      must(!(await owner.words()).includes(message), "The post from another site was stored.");
    },
  },
];
