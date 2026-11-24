import { enidProxy } from "../../src/index";

export const proxy = enidProxy({ imageHosts: ["cdn.example.com"], embeds: ["youtube", "vimeo"] });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
