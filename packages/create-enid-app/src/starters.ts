/** The starters made for a kind of business: create-enid-app my-site --template restaurant | salon | trades. */
import { RESTAURANT } from "./restaurant";
import { SALON } from "./salon";
import type { Starter } from "./starter-kit";
import { TRADES } from "./trades";
import { websiteFiles } from "./website";

export const STARTERS: readonly Starter[] = [RESTAURANT, SALON, TRADES];
export const STARTER_IDS = ["restaurant", "salon", "trades"] as const;
export const starterOf = (template: string): Starter | undefined => STARTERS.find((s) => s.id === template);

/** The starter's files: its graph, images, agents, seed, and enid/site.ts, on the website template's production setup. */
export function starterFiles(name: string, starter: Starter): Record<string, string> {
  return {
    ...websiteFiles(name, starter),
    ...Object.fromEntries(Object.entries(starter.images).map(([file, svg]) => [`public/${file}`, svg])),
  };
}

export const starterReadme = (s: Starter): string => `
## What you start with

A site for a business like yours: ${s.line}.

${s.readme.map((l) => `- ${l}`).join("\n")}
- **One theme node** holds every colour, font, and corner. The pictures are in \`public/\`. Change the words, prices, and contact details before you open: they are samples.
- **Enid's built-in agents** in \`enid/agents.ts\`. They propose; you approve at \`/_enid/approvals\`. Without a model key they spend nothing.
- **Ready to connect with other sites.** \`links\` in \`enid/site.ts\` says what a connected site may ask of yours. Nothing is shared until you approve a connection. See the docs, connected-sites.md.

## In production

\`\`\`bash
cp .env.example .env    # then fill in every value; each line says how to make it
docker compose up       # PostgreSQL, the database setup, the site on http://localhost:3000, and the tick
\`\`\`
`;
