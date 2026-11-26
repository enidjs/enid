/**
 * Internal to Enid: for @enidjs/testing's live model transport only, never for app code. App code
 * reaches the network through the egress guard (`egress` in createApp, or the action's ctx.fetch),
 * which checks every address before this transport connects to it.
 */
export { nodeResolve, nodeTransport } from "./egress";
