/**
 * embed@1's player frame (BUILD_PLAN M3-14; threat T-05): the one place its attributes are set, so
 * the frame a visitor loads by clicking (embed-player.tsx) is exactly the frame the rules describe.
 * Sandboxed, lazy, sending only the origin as referrer; its address comes from embedSrc, never
 * from the graph.
 */
import { createElement, type ReactElement, type Ref } from "react";

export const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-presentation";

export function embedFrame(src: string, title: string, ref?: Ref<HTMLIFrameElement>): ReactElement {
  return createElement("iframe", {
    ...(ref ? { ref } : {}),
    src,
    title,
    loading: "lazy",
    sandbox: EMBED_SANDBOX,
    referrerPolicy: "strict-origin-when-cross-origin",
    allow: "encrypted-media; picture-in-picture; fullscreen",
    allowFullScreen: true,
  });
}
