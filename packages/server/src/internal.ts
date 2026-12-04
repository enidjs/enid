/**
 * Internal to Enid: for @enidjs/next's ModelGateway wiring only, never for app code. The
 * provider guard reaches the model provider, which the app's guard refuses (M4-1).
 */
export { localModelEgress, providerEgress } from "./egress";
