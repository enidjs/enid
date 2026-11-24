import { enidProxy } from "@enidjs/next";
import { STARTER_EMBEDS } from "@enidjs/starter-marketing";

// The same players as enid/site.ts, so the Content-Security-Policy allows exactly the frames the pages embed.
export const proxy = enidProxy({ imageHosts: [], embeds: STARTER_EMBEDS });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
