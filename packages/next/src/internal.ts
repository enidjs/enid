/**
 * Internal to Enid: for @enidjs/testing's live model transport only, never for app code. App code
 * reaches the network through the egress guard (`egress` in createApp, or the action's ctx.fetch),
 * which checks every address before this transport connects to it.
 */
export { nodeResolve, nodeTransport } from "./egress";
// The local model endpoint's transport, and building a model's route as the app does, for `enid eval --model`.
export { nodeLocalTransport } from "./local-transport";
export { modelRoute, providerTransport, type ModelWiring } from "./models";
