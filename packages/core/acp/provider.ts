/**
 * The model-catalog face of an ACP harness.
 *
 * A harness registers as a normal `Provider` under `acp:<harnessId>` with
 * the cached catalog's models, so every existing surface — the model
 * picker, session model resolution, thinking settings, recents — works on
 * it unchanged. Two seams mark it as not-yet-runnable:
 *
 *  - `customStream` answers every request with a single `error` event
 *    carrying the localized "not runnable yet" text, so a session that
 *    already names an `acp:` model fails its run cleanly instead of
 *    resolving through the Vercel transport. Stage B replaces this stream
 *    with the real ACP session.
 *  - `resolveCredential` returns a sentinel key so `checkAuth`/
 *    `hasConfiguredAuth` treat the harness as configured without an API
 *    key ever being stored for it.
 */

import type {
  Model,
  ModelThinkingLevel,
  Provider,
  ResolvedAuth,
  ThinkingLevelMap,
} from "../ai/catalog.ts";
import { createAssistantMessageEventStream } from "../ai/event-stream.ts";
import type { Api } from "../domain/model.ts";
import { type AcpConfigOptionSummary, acpProviderId } from "../shared/acp.ts";
import type { AcpHarnessRecord } from "./store.ts";

const LEVEL_VALUES: readonly ModelThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Config option ids that carry thinking effort when no option declares
 * the `thought_level` category (the spec's fallback names). */
const THINKING_OPTION_IDS = ["reasoning_effort", "thinking", "effort"];

function levelOfText(text: string): ModelThinkingLevel | undefined {
  const lower = text.toLowerCase();
  return LEVEL_VALUES.find((level) => level === lower);
}

/** The config option that carries thinking effort, when its values all map
 * onto Lumisca's levels (a partially mappable option is refused rather
 * than silently dropping a real choice). */
export function thinkingOptionOf(
  options: readonly AcpConfigOptionSummary[],
): AcpConfigOptionSummary | undefined {
  const option =
    options.find((o) => o.category === "thought_level") ??
    options.find((o) => THINKING_OPTION_IDS.includes(o.id));
  if (option === undefined || option.values.length === 0) return undefined;
  for (const value of option.values) {
    if (
      levelOfText(value.value) === undefined &&
      levelOfText(value.name) === undefined
    ) {
      return undefined;
    }
  }
  return option;
}

/** The thinking option of a catalog as a level→option-value map, or
 * undefined when none maps cleanly (see thinkingOptionOf). */
function thinkingMapOf(
  options: readonly AcpConfigOptionSummary[],
): ThinkingLevelMap | undefined {
  const option = thinkingOptionOf(options);
  if (option === undefined) return undefined;
  const map: ThinkingLevelMap = {};
  for (const value of option.values) {
    const level = levelOfText(value.value) ?? levelOfText(value.name);
    if (level === undefined) return undefined;
    map[level] = value.value;
  }
  return map;
}

/** The registry provider for one stored harness. `runError` is called per
 * request (not captured at registration) so the failure text follows the
 * app's language at run time. */
export function acpProviderOf(
  record: AcpHarnessRecord,
  runError: () => string,
): Provider {
  const providerId = acpProviderId(record.id);
  const thinkingMap = thinkingMapOf(record.catalog?.configOptions ?? []);
  const models: Model<Api>[] = (record.catalog?.models ?? []).map((model) => ({
    id: model.id,
    name: model.name,
    api: "acp" as Api,
    provider: providerId,
    ...(thinkingMap !== undefined
      ? { reasoning: true, thinkingLevelMap: thinkingMap }
      : {}),
    input:
      model.image === true
        ? (["text", "image"] as ("text" | "image")[])
        : (["text"] as ("text" | "image")[]),
  }));
  const auth: ResolvedAuth = {
    auth: { apiKey: "acp" },
    source: providerId,
  };
  return {
    id: providerId,
    name: record.name,
    getModels: () => models,
    resolveCredential: () => Promise.resolve(auth),
    auth: {
      apiKey: {
        name: record.name,
        resolve: () => Promise.resolve(auth),
      },
    },
    customStream: () => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "error", errorMessage: runError() });
      stream.end();
      return stream;
    },
  };
}
