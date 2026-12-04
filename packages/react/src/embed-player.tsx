"use client";
/**
 * embed@1's click-to-load player (A3.8). The page carries a placeholder: a button, named by the
 * video's title, over the site's own poster image if there is one. Nothing is fetched from the
 * player's host until the visitor presses it (a click, Enter, or Space); then the player frame
 * (embedFrame, unchanged) replaces it and takes the focus, so a keyboard user lands in the player.
 * The frame's address is built on the server (embedSrc) and only passed through here.
 */
import { createElement, useEffect, useRef, useState, type ReactElement } from "react";
import { embedFrame } from "./embed-frame";

export interface EmbedPlayerProps {
  /** The player address, from embedSrc. */
  src: string;
  title: string;
  /** A same-site or allowed-host image (checked by the renderer like any image prop). */
  poster?: string;
}

export function EmbedPlayer({ src, title, poster }: EmbedPlayerProps): ReactElement {
  const [loaded, setLoaded] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    // This package's types carry no DOM library: the frame element is focused as the browser's own.
    if (loaded) (frame.current as unknown as { focus?: () => void } | null)?.focus?.();
  }, [loaded]);
  if (loaded) return embedFrame(src, title, frame);
  return createElement(
    "button",
    { type: "button", className: "enid-embed-play", onClick: () => setLoaded(true) },
    poster ? createElement("img", { src: poster, alt: "", loading: "lazy", decoding: "async", className: "enid-embed-poster" }) : null,
    createElement("span", { className: "enid-embed-icon", "aria-hidden": "true" }),
    createElement("span", { className: "enid-embed-title" }, title),
  );
}
