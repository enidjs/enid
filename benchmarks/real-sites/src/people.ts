/**
 * The people of a run, each in their own browser: staff (development sign-in), customers who sign
 * up with an emailed link (development prints it in the terminal), and a stranger who never signs in.
 */
import type { Browser, BrowserContext, Page, Response } from "playwright";
import type { RunningApp } from "./app";

export type StaffRole = "owner" | "editor" | "viewer";

export interface Person {
  name: string;
  context: BrowserContext;
  page: Page;
  /** Opens a path of the site. */
  open: (path: string) => Promise<Response | null>;
  /** The words on the page. */
  words: () => Promise<string>;
  /**
   * A post a script on this person's own page could send: JSON, with their session and its token.
   * Used by the security probes, which do not stop at what the page's forms offer.
   */
  post: (path: string, body: unknown) => Promise<{ status: number; text: string }>;
}

export class People {
  private readonly signedIn = new Map<string, Promise<Person>>();
  constructor(
    private readonly browser: Browser,
    private readonly app: RunningApp,
  ) {}

  private async person(name: string, viewport = { width: 1280, height: 900 }): Promise<Person> {
    const context = await this.browser.newContext({ viewport, baseURL: this.app.base });
    context.setDefaultTimeout(8000);
    context.setDefaultNavigationTimeout(30_000);
    const page = await context.newPage();
    return {
      name,
      context,
      page,
      open: (path) => page.goto(path, { waitUntil: "load" }),
      words: async () => (await page.locator("body").innerText()).replace(/\s+/g, " "),
      post: async (path, body) => {
        const cookies = await context.cookies(this.app.base);
        const csrf = cookies.find((c) => c.name === "__Host-enid-csrf")?.value ?? "";
        const r = await context.request.post(path, {
          headers: {
            origin: this.app.base,
            "sec-fetch-site": "same-origin",
            "x-enid-csrf": csrf,
            "idempotency-key": crypto.randomUUID(),
          },
          data: body,
          maxRedirects: 0,
        });
        return { status: r.status(), text: await r.text() };
      },
    };
  }

  /** Someone with no account. A new browser each time. */
  stranger(viewport?: { width: number; height: number }) {
    return this.person("stranger", viewport);
  }

  staff(role: StaffRole): Promise<Person> {
    return this.once(`staff:${role}`, async () => {
      const p = await this.person(role);
      await p.context.addCookies([{ name: "enid_dev_user", value: role, url: this.app.base }]);
      await p.open("/");
      return p;
    });
  }

  /** A customer with an account: signs up the first time, and is the same person after that. */
  customer(name: string): Promise<Person> {
    return this.once(`customer:${name}`, async () => {
      const p = await this.person(name);
      const email = `${name}@example.com`;
      const at = await p.open("/_enid/sign-in");
      if (!at || at.status() !== 200) throw new Error(`Customers cannot sign up: /_enid/sign-in answered ${at?.status()}.`);
      await p.page.getByLabel("Email").first().fill(email);
      const printed = this.app.log().length;
      await p.page.getByRole("button", { name: "Email me a link" }).click();
      let link: string | undefined;
      for (let i = 0; i < 100 && !link; i++) {
        const mail = this.app.log().slice(printed);
        if (mail.includes(`Mail to ${email} `)) link = /https?:\/\/\S+\/_enid\/sign-in\/email#t=[\w-]+/.exec(mail)?.[0];
        if (!link) await p.page.waitForTimeout(100);
      }
      if (!link) throw new Error(`Customers cannot sign up: no sign-up link was sent to ${email}.`);
      await p.page.goto(link, { waitUntil: "load" });
      for (let i = 0; i < 100; i++) {
        if ((await p.context.cookies(this.app.base)).some((c) => c.name === "__Host-enid-session")) {
          // The page goes on to the site by itself: wait for that, or it interrupts the next step.
          await p.page.waitForURL((u) => !u.pathname.startsWith("/_enid/sign-in"), { timeout: 5000 }).catch(() => {});
          return p;
        }
        // The link's page may ask for one press, so a mail scanner that opens links signs nobody in.
        const go = p.page.getByRole("button").first();
        if (i % 10 === 5 && (await go.isVisible().catch(() => false))) await go.click().catch(() => {});
        await p.page.waitForTimeout(100);
      }
      throw new Error("The sign-up link did not sign the customer in.");
    });
  }

  private once(key: string, make: () => Promise<Person>): Promise<Person> {
    const known = this.signedIn.get(key);
    if (known) return known;
    const made = make();
    this.signedIn.set(key, made);
    return made;
  }
}
