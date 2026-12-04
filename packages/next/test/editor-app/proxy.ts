import { STARTER_EMBEDS } from "@enidjs/starter-marketing";
import { enidProxy } from "../../src/index";

export const proxy = enidProxy({ imageHosts: [], embeds: STARTER_EMBEDS });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
