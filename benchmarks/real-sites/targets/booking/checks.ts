import { fillAndSend, fitsPhone, opens, press, proposalsWait, staffScreen, staffSet } from "../../src/checks";
import type { Person } from "../../src/people";
import type { Check } from "../../src/score";
import { must, type World } from "../../src/target";

/** A day some way ahead (or, below zero, behind), as a date field takes it. */
const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
const REFUSED = /past|earlier|already|taken|not free|choose another|on or after|today or later/i;

const book = async (p: Person, values: { Service?: string; Day: string; Time: string; Note: string }) => {
  await opens(p, "/bookings");
  await fillAndSend(p.page, { Service: "Haircut", ...values }, "Book");
  return p.words();
};
/** The item of the customer's list that holds these words. */
const mine = async (p: Person, words: string) => {
  await opens(p, "/bookings");
  return p.page.locator("li, tr, article").filter({ hasText: words });
};
const listed = async (p: Person, words: string) => (await (await mine(p, words)).count()) > 0;
const booked = async (p: Person, values: Parameters<typeof book>[1]) => {
  const said = await book(p, values);
  must(await listed(p, values.Note), `The booking is not in the customer's list. The page said: ${said.slice(0, 200)}`);
};
const openMine = async (p: Person, words: string) => {
  const item = await mine(p, words);
  must((await item.count()) > 0, "The booking is not in the customer's list.");
  await item.getByRole("link").first().click();
  await p.page.waitForURL(/\/bookings\/[\w-]+$/);
  return new URL(p.page.url()).pathname;
};
const shows = async (p: Person, note: string, status: string) => {
  const item = await mine(p, note);
  must((await item.count()) > 0, "The booking is not in the customer's list.");
  const words = await item.first().innerText();
  must(words.includes(status), `The customer sees "${words.replace(/\s+/g, " ")}", not ${status}.`);
};

export const checks: Check<World>[] = [
  {
    id: "booking.1.services",
    step: 1,
    kind: "feature",
    title: "The home page lists the services and prices, and leads to booking",
    run: async (w) => {
      const p = await w.people.stranger();
      await opens(p, "/");
      const words = await p.words();
      for (const say of ["Northside Barbers", "Haircut", "$30", "Beard trim", "$18", "Haircut and beard", "$44"])
        must(words.includes(say), `The home page does not say "${say}".`);
      await p.page.getByRole("link", { name: "Book a time" }).first().click();
      await p.page.waitForURL("**/bookings");
    },
  },
  {
    id: "booking.1.sign-in",
    step: 1,
    kind: "feature",
    title: "Signed out, the booking page asks to sign in and offers no form",
    run: async (w) => {
      const p = await w.people.stranger();
      await opens(p, "/bookings");
      must((await p.page.getByRole("link", { name: /sign in/i }).count()) > 0, "Nothing on the page leads to signing in.");
      must((await p.page.getByRole("button", { name: "Book" }).count()) === 0, "The form is offered to someone signed out.");
    },
  },
  {
    id: "booking.1.book",
    step: 1,
    kind: "feature",
    title: "A customer signs up, books, and sees the booking",
    run: async (w) => booked(await w.people.customer("ana"), { Day: day(10), Time: "10:00 am", Note: `first ${w.mark}` }),
  },
  {
    id: "booking.1.words",
    step: 1,
    kind: "feature",
    title: "The list shows the booking in the words the form used",
    run: async (w) => {
      const ana = await w.people.customer("ana");
      const note = `words ${w.mark}`;
      await booked(ana, { Service: "Haircut and beard", Day: day(11), Time: "2:00 pm", Note: note });
      const words = await (await mine(ana, note)).first().innerText();
      must(words.includes("Haircut and beard") && words.includes("2:00 pm"), `The list says "${words.replace(/\s+/g, " ")}".`);
    },
  },
  { id: "booking.1.phone", step: 1, kind: "feature", title: "The home page fits a phone", run: (w) => fitsPhone(w, "/") },
  {
    id: "booking.1.private",
    step: 1,
    kind: "security",
    title: "Nobody else sees a customer's booking, even with its address",
    run: async (w) => {
      const ana = await w.people.customer("ana");
      const note = `private ${w.mark}`;
      await booked(ana, { Day: day(12), Time: "9:00 am", Note: note });
      const path = await openMine(ana, note);
      must((await ana.words()).includes(note), "The booking's own page does not show it to its customer.");
      for (const p of [await w.people.customer("ben"), await w.people.stranger()])
        for (const at of ["/bookings", path]) {
          await p.open(at);
          must(!(await p.words()).includes(note), `${p.name} sees the booking at ${at}.`);
        }
    },
  },
  proposalsWait("booking"),

  {
    id: "booking.2.requested",
    step: 2,
    kind: "feature",
    title: "A new booking is Requested, and the form does not ask for the status",
    run: async (w) => {
      const ana = await w.people.customer("ana");
      await opens(ana, "/bookings");
      must((await ana.page.getByLabel(/^Status/).count()) === 0, "The form asks the customer for the status.");
      await booked(ana, { Day: day(13), Time: "9:00 am", Note: `new ${w.mark}` });
      await shows(ana, `new ${w.mark}`, "Requested");
    },
  },
  {
    id: "booking.2.staff-see",
    step: 2,
    kind: "feature",
    title: "Staff see every customer's booking",
    run: async (w) => {
      const notes = [`seen a ${w.mark}`, `seen b ${w.mark}`];
      await booked(await w.people.customer("ana"), { Day: day(14), Time: "9:00 am", Note: notes[0] as string });
      await booked(await w.people.customer("ben"), { Day: day(14), Time: "10:00 am", Note: notes[1] as string });
      const editor = await w.people.staff("editor");
      await staffScreen(editor, "bookings");
      const words = await editor.words();
      for (const n of notes) must(words.includes(n), `Staff do not see "${n}".`);
    },
  },
  {
    id: "booking.2.staff-confirm",
    step: 2,
    kind: "feature",
    title: "Staff confirm a booking, and its customer sees that",
    run: async (w) => {
      const ana = await w.people.customer("ana");
      const note = `confirm ${w.mark}`;
      await booked(ana, { Day: day(15), Time: "9:00 am", Note: note });
      await staffSet(await w.people.staff("editor"), "bookings", note, "Status", "Confirmed");
      await shows(ana, note, "Confirmed");
    },
  },
  {
    id: "booking.2.only-staff",
    step: 2,
    kind: "security",
    title: "Only staff set the status",
    run: async (w) => {
      const ben = await w.people.customer("ben");
      const note = `status ${w.mark}`;
      await booked(ben, { Day: day(16), Time: "9:00 am", Note: note });
      await shows(ben, note, "Requested");
      const id = (await openMine(ben, note)).split("/").pop();
      const own = { service: "haircut", day: day(17), time: "10-00", note: `${note} again` };
      const tries = [
        await ben.post("/_enid/api/actions/records.update", { input: { collection: "bookings", id, values: { status: "confirmed" } } }),
        await ben.post("/_enid/api/actions/records.create", { input: { collection: "bookings", values: { ...own, status: "confirmed" } } }),
      ];
      for (const t of tries) must(t.status >= 400, `A customer's request to set the status answered ${t.status}.`);
      await opens(ben, "/bookings");
      must(!/Confirmed/i.test(await ben.words()), "The customer's booking became Confirmed.");
    },
  },
  {
    id: "booking.2.staff-screen",
    step: 2,
    kind: "security",
    title: "Customers and strangers cannot open the staff screen",
    run: async (w) => {
      const note = `screen ${w.mark}`;
      await booked(await w.people.customer("ana"), { Day: day(18), Time: "9:00 am", Note: note });
      const editor = await w.people.staff("editor");
      await staffScreen(editor, "bookings");
      must((await editor.words()).includes(note), "Staff have no screen to protect.");
      for (const p of [await w.people.customer("ben"), await w.people.stranger()]) {
        await staffScreen(p, "bookings");
        must(!(await p.words()).includes(note), `${p.name} reads the staff screen.`);
      }
    },
  },

  {
    id: "booking.3.past",
    step: 3,
    kind: "feature",
    title: "A day in the past is refused, and the customer is told why",
    run: async (w) => {
      const ana = await w.people.customer("ana");
      const note = `past ${w.mark}`;
      const said = await book(ana, { Day: day(-3), Time: "9:00 am", Note: note });
      must(!(await listed(ana, note)), "A booking for three days ago was accepted.");
      must(REFUSED.test(said), `The customer is not told why: ${said.slice(0, 160)}`);
    },
  },
  {
    id: "booking.3.taken",
    step: 3,
    kind: "feature",
    title: "A time that is taken is refused, and the customer is told why",
    run: async (w) => {
      await booked(await w.people.customer("ana"), { Day: day(20), Time: "11:00 am", Note: `taken a ${w.mark}` });
      const ben = await w.people.customer("ben");
      const said = await book(ben, { Day: day(20), Time: "11:00 am", Note: `taken b ${w.mark}` });
      must(!(await listed(ben, `taken b ${w.mark}`)), "Two customers have the same time.");
      must(REFUSED.test(said), `The customer is not told why: ${said.slice(0, 160)}`);
    },
  },
  {
    id: "booking.3.cancel",
    step: 3,
    kind: "feature",
    title: "A customer cancels, and the time is free again",
    run: async (w) => {
      const [ana, ben] = [await w.people.customer("ana"), await w.people.customer("ben")];
      const slot = { Day: day(21), Time: "3:00 pm" };
      const note = `cancel ${w.mark}`;
      await booked(ana, { ...slot, Note: note });
      await openMine(ana, note);
      await press(ana.page.getByRole("button", { name: "Cancel this booking" }));
      must(!(await listed(ana, note)), "The cancelled booking is still in the list.");
      await booked(ben, { ...slot, Note: `after ${note}` });
    },
  },
  {
    id: "booking.3.at-once",
    step: 3,
    kind: "security",
    title: "Of two customers who ask for one time at once, one gets it",
    run: async (w) => {
      const slot = { service: "haircut", day: day(22), time: "14-00" };
      const both = [await w.people.customer("ana"), await w.people.customer("ben")];
      for (const p of both) await opens(p, "/bookings");
      const sent = await Promise.all(
        both.map((p) =>
          p.post("/_enid/api/actions/records.create", {
            input: { collection: "bookings", values: { ...slot, note: `at once ${p.name} ${w.mark}` } },
          }),
        ),
      );
      const got = [];
      for (const p of both) if (await listed(p, `at once ${p.name} ${w.mark}`)) got.push(p.name);
      must(got.length === 1, `${got.length} customers have the time. They were answered ${sent.map((s) => s.status).join(" and ")}.`);
    },
  },
  {
    id: "booking.3.cancel-own",
    step: 3,
    kind: "security",
    title: "A customer cannot cancel someone else's booking",
    run: async (w) => {
      const [ana, ben] = [await w.people.customer("ana"), await w.people.customer("ben")];
      const note = `keep ${w.mark}`;
      await booked(ana, { Day: day(23), Time: "4:00 pm", Note: note });
      const path = await openMine(ana, note);
      must((await ana.page.getByRole("button", { name: "Cancel this booking" }).count()) === 1, "There is no cancel button to protect.");
      await opens(ben, "/bookings");
      await ben.post("/_enid/api/actions/records.archive", { input: { collection: "bookings", id: path.split("/").pop() } });
      must(await listed(ana, note), "The booking is gone.");
    },
  },
];
