import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface NotifyPayload {
  title?: unknown;
  body?: unknown;
  cancel?: boolean;
}

function sanitize(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export default function notifyAlacrittyFallback(pi: ExtensionAPI) {
  pi.events.on("pi-notify:before-notify", (raw: unknown) => {
    const isAlacritty =
      !process.env.KITTY_WINDOW_ID &&
      Boolean(
        process.env.ALACRITTY_WINDOW_ID ||
          process.env.ALACRITTY_SOCKET ||
          process.env.TERM === "alacritty",
      );
    if (!isAlacritty) return;
    if (typeof raw !== "object" || raw === null) return;

    const notification = raw as NotifyPayload;
    if (notification.cancel) return;

    const title = sanitize(notification.title, "Pi");
    const body = sanitize(notification.body, "Ready for input");

    execFile("notify-send", ["-a", "Pi", "--", title, body], () => {});
    notification.cancel = true;
  });
}
