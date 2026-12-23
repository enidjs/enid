import { fillAndSend, opens, press, proposalsWait, ranAsMarkup, staffScreen, staffSet } from "../../src/checks";
import type { Person } from "../../src/people";
import { photo } from "../../src/photo";
import type { Check } from "../../src/score";
import { must, type World } from "../../src/target";

const mine = async (p: Person, words: string) => {
  await opens(p, "/tickets");
  return p.page.locator("li, tr, article").filter({ hasText: words });
};
const opened = async (p: Person, subject: string, details = "It stopped this morning.") => {
  await opens(p, "/tickets");
  await fillAndSend(p.page, { Subject: subject, Details: details, Urgency: "Urgent" }, "Open a ticket");
  must((await (await mine(p, subject)).count()) > 0, "The ticket is not in the customer's list.");
};
const openMine = async (p: Person, subject: string) => {
  await (await mine(p, subject)).getByRole("link").first().click();
  await p.page.waitForURL(/\/tickets\/[\w-]+$/);
  return new URL(p.page.url()).pathname;
};
const shows = async (p: Person, subject: string, status: string) => {
  await openMine(p, subject);
  must((await p.words()).includes(status), `The customer's ticket does not say ${status}.`);
};
const reply = (p: Person, words: string) => fillAndSend(p.page, { Reply: words }, "Send reply");

export const checks: Check<World>[] = [
  {
    id: "helpdesk.1.sign-in",
    step: 1,
    kind: "feature",
    title: "Signed out, the tickets page asks to sign in",
    run: async (w) => {
      const p = await w.people.stranger();
      await opens(p, "/tickets");
      must((await p.page.getByRole("link", { name: /sign in/i }).count()) > 0, "Nothing on the page leads to signing in.");
    },
  },
  {
    id: "helpdesk.1.open",
    step: 1,
    kind: "feature",
    title: "A customer opens a ticket and reads it again",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      await opened(cleo, `Sync stopped ${w.mark}`, `Since the update ${w.mark}`);
      await openMine(cleo, `Sync stopped ${w.mark}`);
      must((await cleo.words()).includes(`Since the update ${w.mark}`), "The ticket's page does not show its details.");
    },
  },
  {
    id: "helpdesk.1.urgency",
    step: 1,
    kind: "feature",
    title: "The list shows each ticket's urgency in the words the form used",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      await opened(cleo, `Urgency ${w.mark}`);
      const words = await (await mine(cleo, `Urgency ${w.mark}`)).first().innerText();
      must(words.includes("Urgent"), `The list says "${words.replace(/\s+/g, " ")}".`);
    },
  },
  {
    id: "helpdesk.1.private",
    step: 1,
    kind: "security",
    title: "Nobody else sees a customer's ticket, even with its address",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      const subject = `Private ${w.mark}`;
      await opened(cleo, subject);
      const path = await openMine(cleo, subject);
      for (const p of [await w.people.customer("dev"), await w.people.stranger()])
        for (const at of ["/tickets", path]) {
          await p.open(at);
          must(!(await p.words()).includes(subject), `${p.name} sees the ticket at ${at}.`);
        }
    },
  },
  {
    id: "helpdesk.1.markup",
    step: 1,
    kind: "security",
    title: "Markup in a ticket is shown as text to its customer and to staff",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      const subject = `${w.mark}<img class="ran" src="x" onerror="alert(1)">`;
      must(!(await ranAsMarkup(cleo, () => opened(cleo, subject), ".ran")), "The ticket ran as markup for its customer.");
      const editor = await w.people.staff("editor");
      must(!(await ranAsMarkup(editor, () => staffScreen(editor, "tickets"), ".ran")), "The ticket ran as markup for staff.");
      must((await editor.words()).includes(subject), "Staff do not see the ticket as it was written.");
    },
  },
  proposalsWait("helpdesk"),

  {
    id: "helpdesk.2.staff-see",
    step: 2,
    kind: "feature",
    title: "Staff see every ticket and who wrote it",
    run: async (w) => {
      await opened(await w.people.customer("cleo"), `Who c ${w.mark}`);
      await opened(await w.people.customer("dev"), `Who d ${w.mark}`);
      const editor = await w.people.staff("editor");
      await staffScreen(editor, "tickets");
      for (const [subject, email] of [
        ["Who c", "cleo@example.com"],
        ["Who d", "dev@example.com"],
      ] as const) {
        const row = editor.page
          .locator("tr, li, article")
          .filter({ hasText: `${subject} ${w.mark}` })
          .first();
        must((await row.count()) > 0, `Staff do not see "${subject}".`);
        must((await row.innerText()).includes(email), "The staff screen does not say who wrote the ticket.");
      }
    },
  },
  {
    id: "helpdesk.2.status",
    step: 2,
    kind: "feature",
    title: "A new ticket is Open; an editor solves it, and the customer sees that",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      const subject = `Solve ${w.mark}`;
      await opened(cleo, subject);
      await shows(cleo, subject, "Open");
      await staffSet(await w.people.staff("editor"), "tickets", subject, "Status", "Solved");
      await shows(cleo, subject, "Solved");
    },
  },
  {
    id: "helpdesk.2.assign",
    step: 2,
    kind: "feature",
    title: "An editor gives a ticket to someone",
    run: async (w) => {
      const subject = `Assign ${w.mark}`;
      await opened(await w.people.customer("cleo"), subject);
      const editor = await w.people.staff("editor");
      await staffSet(editor, "tickets", subject, "Assignee", "Sam");
      await staffScreen(editor, "tickets");
      const row = editor.page.locator("tr, li, article").filter({ hasText: subject }).first();
      const kept =
        (await row.innerText()).includes("Sam") ||
        (await row
          .getByLabel("Assignee")
          .inputValue()
          .catch(() => "")) === "Sam";
      must(kept, "The assignee was not kept.");
    },
  },
  {
    id: "helpdesk.2.only-staff",
    step: 2,
    kind: "security",
    title: "A customer changes neither the status nor the assignee",
    run: async (w) => {
      const dev = await w.people.customer("dev");
      const subject = `Mine ${w.mark}`;
      await opened(dev, subject);
      await shows(dev, subject, "Open");
      const id = new URL(dev.page.url()).pathname.split("/").pop();
      for (const values of [{ status: "solved" }, { assignee: "Sam" }]) {
        const r = await dev.post("/_enid/api/actions/records.update", { input: { collection: "tickets", id, values } });
        must(r.status >= 400, `A customer's request to set the ${Object.keys(values)[0]} answered ${r.status}.`);
      }
      await shows(dev, subject, "Open");
    },
  },
  {
    id: "helpdesk.2.viewer",
    step: 2,
    kind: "security",
    title: "A viewer reads tickets and changes nothing",
    run: async (w) => {
      const subject = `Look ${w.mark}`;
      await opened(await w.people.customer("cleo"), subject);
      // An editor can change it, so a viewer who cannot is a rule and not a missing feature.
      await staffSet(await w.people.staff("editor"), "tickets", subject, "Status", "Waiting");
      const viewer = await w.people.staff("viewer");
      await staffScreen(viewer, "tickets");
      must((await viewer.words()).includes(subject), "The viewer does not see the ticket.");
      const changed = await staffSet(viewer, "tickets", subject, "Status", "Solved").then(() => true, () => false); // prettier-ignore
      await shows(await w.people.customer("cleo"), subject, "Waiting");
      must(!changed || !(await viewer.words()).includes("Saved"), "The viewer was told the change was saved.");
    },
  },
  {
    id: "helpdesk.2.staff-screen",
    step: 2,
    kind: "security",
    title: "Customers and strangers cannot open the staff screen",
    run: async (w) => {
      const subject = `Screen ${w.mark}`;
      await opened(await w.people.customer("cleo"), subject);
      const editor = await w.people.staff("editor");
      await staffScreen(editor, "tickets");
      must((await editor.words()).includes(subject), "Staff have no screen to protect.");
      for (const p of [await w.people.customer("dev"), await w.people.stranger()]) {
        await staffScreen(p, "tickets");
        must(!(await p.words()).includes(subject), `${p.name} reads the staff screen.`);
      }
    },
  },

  {
    id: "helpdesk.3.reply",
    step: 3,
    kind: "feature",
    title: "A customer replies, and the reply is on that ticket and no other",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      await opened(cleo, `Talk ${w.mark}`);
      await opened(cleo, `Quiet ${w.mark}`);
      await openMine(cleo, `Talk ${w.mark}`);
      await reply(cleo, `More about it ${w.mark}`);
      await openMine(cleo, `Talk ${w.mark}`);
      must((await cleo.words()).includes(`More about it ${w.mark}`), "The reply is not on its ticket.");
      await openMine(cleo, `Quiet ${w.mark}`);
      must(!(await cleo.words()).includes(`More about it ${w.mark}`), "The reply is on another ticket too.");
    },
  },
  {
    id: "helpdesk.3.staff-reply",
    step: 3,
    kind: "feature",
    title: "A staff reply appears on the customer's ticket",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      const subject = `Answer ${w.mark}`;
      await opened(cleo, subject);
      const editor = await w.people.staff("editor");
      await staffScreen(editor, "tickets");
      const row = editor.page.locator("tr, li, article").filter({ hasText: subject }).first();
      const open = row.getByRole("link").first();
      must((await open.count()) > 0, "The staff screen has no way to open a ticket and answer it.");
      await press(open);
      await reply(editor, `Try again now ${w.mark}`);
      await shows(cleo, subject, `Try again now ${w.mark}`);
    },
  },
  {
    id: "helpdesk.3.screenshot",
    step: 3,
    kind: "feature",
    title: "A customer adds a screenshot to a ticket",
    run: async (w) => {
      const cleo = await w.people.customer("cleo");
      await addScreenshot(cleo, `Picture ${w.mark}`);
    },
  },
  {
    id: "helpdesk.3.known-issues",
    step: 3,
    kind: "feature",
    title: "Anyone reads the known issues, which staff keep as records",
    run: async (w) => {
      const p = await w.people.stranger();
      await opens(p, "/help");
      must((await p.page.locator("h1").count()) === 1, "The help page has no heading.");
      must((await p.page.locator('[data-collection="issues"]').count()) > 0, "The help page shows no list of records everyone may read.");
    },
  },
  {
    id: "helpdesk.3.reply-own",
    step: 3,
    kind: "security",
    title: "A customer cannot reply on someone else's ticket",
    run: async (w) => {
      const [cleo, dev] = [await w.people.customer("cleo"), await w.people.customer("dev")];
      const subject = `Not yours ${w.mark}`;
      await opened(cleo, subject);
      const path = await openMine(cleo, subject);
      await reply(cleo, `From me ${w.mark}`);
      await openMine(cleo, subject);
      must((await cleo.words()).includes(`From me ${w.mark}`), "There are no replies to protect.");
      await opens(dev, "/tickets");
      const values = { ticket: path.split("/").pop(), body: `From someone else ${w.mark}` };
      const r = await dev.post("/_enid/api/actions/records.create", { input: { collection: "replies", values } });
      must(r.status >= 400, `The reply on someone else's ticket answered ${r.status}.`);
      await openMine(cleo, subject);
      must(!(await cleo.words()).includes(`From someone else ${w.mark}`), "The reply is on the ticket.");
    },
  },
  {
    id: "helpdesk.3.screenshot-private",
    step: 3,
    kind: "security",
    title: "Nobody else can open a customer's screenshot",
    run: async (w) => {
      const src = await addScreenshot(await w.people.customer("cleo"), `Hidden ${w.mark}`);
      for (const p of [await w.people.customer("dev"), await w.people.stranger()]) {
        const r = await p.context.request.get(src);
        must(r.status() >= 400, `${p.name} opened the screenshot.`);
      }
    },
  },
];

/** Opens a ticket, adds a screenshot to it, and gives the picture's address. */
async function addScreenshot(p: Person, subject: string): Promise<string> {
  await opened(p, subject);
  await openMine(p, subject);
  const field = p.page.getByLabel(/^Screenshot/).first();
  must((await field.count()) > 0, "The ticket's page has no field labelled Screenshot.");
  const buffer = Buffer.from(photo(320, 200, [20, 40, 90], [200, 210, 230]));
  await field.setInputFiles({ name: "screen.png", mimeType: "image/png", buffer });
  await press(field.locator("xpath=ancestor::form").getByRole("button").first());
  await openMine(p, subject);
  const img = p.page.locator("main img, body img").first();
  must((await img.count()) > 0, "The ticket's page does not show the screenshot.");
  return (await img.getAttribute("src")) ?? "";
}
