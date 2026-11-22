import { enidProxy } from "../../src/index";

export const proxy = enidProxy({ imageHosts: ["cdn.example.com"] });
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
