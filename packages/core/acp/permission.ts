/**
 * The question text a `session/request_permission` card shows. Devin
 * sends its `toolCall` without a title, so the text is rebuilt from what
 * the request does carry: the kind of action plus the command or path in
 * `rawInput` — enough for the user to tell what they are approving.
 */

import { isRecord } from "../fs.ts";
import type { MessageKey } from "../shared/i18n/mod.ts";
import type { Locale } from "../shared/mod.ts";
import { translate } from "../shared/mod.ts";

/** Longest the command/path shown on the card before it is ellipsized. */
const DETAIL_MAX = 120;

/** `rawInput` fields that carry the thing a tool wants to act on, in the
 * order they are trusted. */
const DETAIL_FIELDS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "filePath",
  "url",
  "commandLine",
] as const;

/** ACP `tool_call` `kind` → the i18n key whose text names the action. */
const KIND_KEYS: Record<string, MessageKey> = {
  execute: "common.acpPermExecute",
  edit: "common.acpPermEdit",
  delete: "common.acpPermDelete",
  read: "common.acpPermRead",
  move: "common.acpPermMove",
  search: "common.acpPermSearch",
  fetch: "common.acpPermFetch",
};

/** The command or path a permission request acts on, one line, capped. */
export function permissionDetailOf(rawInput: unknown): string {
  if (!isRecord(rawInput)) return "";
  for (const field of DETAIL_FIELDS) {
    const value = rawInput[field];
    if (typeof value !== "string" || value.trim() === "") continue;
    const flat = value.trim().replaceAll(/\s+/g, " ");
    return flat.length > DETAIL_MAX ? `${flat.slice(0, DETAIL_MAX)}…` : flat;
  }
  return "";
}

/** One line of question text for the ask card: the toolCall's own title
 * when the agent sent one, else a localized "<action>: <detail>" built
 * from the kind and rawInput, else a generic ask. */
export function acpPermissionText(toolCall: unknown, locale: Locale): string {
  if (!isRecord(toolCall)) {
    return translate(locale, "common.acpPermAsk");
  }
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (title !== "") return title;
  const detail = permissionDetailOf(toolCall.rawInput);
  if (detail === "") {
    return translate(locale, "common.acpPermAsk");
  }
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const key = KIND_KEYS[kind] ?? "common.acpPermOther";
  return translate(locale, key, { detail });
}
