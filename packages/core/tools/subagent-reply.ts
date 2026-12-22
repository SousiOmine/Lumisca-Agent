import type { Tool, ToolResult } from "../ports/tool.ts";

/** The tool a one-shot sub-agent answers with when the task asked for a
 * structured result (the task tool's `schema`). Not part of any other tool
 * set: it exists only on the sub-agent the schema was given to. */
export const SUBAGENT_REPLY_TOOL = "reply";

/** The largest reply accepted, in JSON characters. A reply is a small
 * result object for the caller's program; a whole document is a report,
 * not a structured result. */
export const MAX_SUBAGENT_REPLY_CHARS = 64_000;

/** Where a one-shot sub-agent's accepted reply is held, between the reply
 * tool call and the run's settlement (see tools/subagent-spawn.ts and
 * tools/subagent-run.ts). Undefined value = no reply yet. */
export interface SubagentReplySlot {
  value?: unknown;
}

/** Check a reply against the JSON Schema subset a task's `schema` uses:
 * type (one name or a list), enum, object properties / required /
 * additionalProperties, and array items. Returns a sentence naming the
 * field at fault, or undefined when the value fits. */
export function checkReplySchema(
  schema: unknown,
  value: unknown,
  path = "reply",
): string | undefined {
  if (schema === true || schema === undefined) return undefined;
  if (schema === false) return `${path} is not allowed`;
  if (typeof schema !== "object" || schema === null) return undefined;
  const spec = schema as Record<string, unknown>;
  if (
    Array.isArray(spec.enum) &&
    !spec.enum.some((each) => deepEqual(each, value))
  ) {
    return `${path} must be one of the allowed values`;
  }
  const types =
    typeof spec.type === "string"
      ? [spec.type]
      : Array.isArray(spec.type)
        ? spec.type.filter((each): each is string => typeof each === "string")
        : [];
  if (types.length > 0 && !types.some((type) => hasJsonType(type, value))) {
    return `${path} must be ${types.join(" or ")}`;
  }
  if (
    hasJsonType("object", value) &&
    typeof value === "object" &&
    value !== null
  ) {
    const object = value as Record<string, unknown>;
    const properties =
      typeof spec.properties === "object" && spec.properties !== null
        ? (spec.properties as Record<string, unknown>)
        : {};
    if (Array.isArray(spec.required)) {
      for (const name of spec.required) {
        if (typeof name !== "string") continue;
        if (!Object.hasOwn(object, name) || object[name] === undefined) {
          return `${path}.${name} is required`;
        }
      }
    }
    for (const [name, each] of Object.entries(object)) {
      if (Object.hasOwn(properties, name)) {
        const problem = checkReplySchema(
          properties[name],
          each,
          `${path}.${name}`,
        );
        if (problem !== undefined) return problem;
      } else if (spec.additionalProperties === false) {
        return `${path}.${name} is not a field of the reply schema`;
      } else if (
        typeof spec.additionalProperties === "object" &&
        spec.additionalProperties !== null
      ) {
        const problem = checkReplySchema(
          spec.additionalProperties,
          each,
          `${path}.${name}`,
        );
        if (problem !== undefined) return problem;
      }
    }
  }
  if (hasJsonType("array", value)) {
    const items = spec.items;
    if (Array.isArray(items)) {
      for (const [index, each] of (value as unknown[]).entries()) {
        const itemSchema = items[index];
        if (itemSchema === undefined) continue;
        const problem = checkReplySchema(itemSchema, each, `${path}[${index}]`);
        if (problem !== undefined) return problem;
      }
    } else if (items !== undefined) {
      for (const [index, each] of (value as unknown[]).entries()) {
        const problem = checkReplySchema(items, each, `${path}[${index}]`);
        if (problem !== undefined) return problem;
      }
    }
  }
  return undefined;
}

function hasJsonType(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function refusal(text: string): ToolResult {
  return {
    content: [{ type: "text", text: `[reply refused]\n${text}` }],
    details: { rejected: true },
  };
}

/** Build the `reply` tool of a one-shot sub-agent: its parameters ARE the
 * task's schema, so the model passes the result object directly. A reply
 * that does not fit the schema is refused with the field at fault and does
 * not set the slot (the model may correct it and call reply again). A fit
 * reply is recorded in `slot`; the run ends after that turn (see
 * tools/subagent-runner.ts and subagent-spawn.ts). */
export function createSubagentReplyTool(
  schema: Record<string, unknown>,
  slot: SubagentReplySlot,
): Tool {
  return {
    name: SUBAGENT_REPLY_TOOL,
    label: "Reply",
    description:
      "Return the structured result of this task. Call it once when the " +
      "work is done, with the arguments the task's schema describes; your " +
      "task ends with this call. Check the required fields and types " +
      "before calling.",
    parameters: schema as never,
    execute: (_toolCallId, params): Promise<ToolResult> => {
      let encoded: string;
      try {
        encoded = JSON.stringify(params ?? null) ?? "null";
      } catch {
        return Promise.resolve(refusal("The reply is not JSON-serializable."));
      }
      if (encoded.length > MAX_SUBAGENT_REPLY_CHARS) {
        return Promise.resolve(
          refusal(
            `The reply is ${encoded.length} characters; the limit is ` +
              `${MAX_SUBAGENT_REPLY_CHARS}. Summarize it.`,
          ),
        );
      }
      const problem = checkReplySchema(schema, params);
      if (problem !== undefined) {
        return Promise.resolve(
          refusal(`The reply does not fit the schema: ${problem}.`),
        );
      }
      slot.value = params;
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              "Reply recorded. Your task is complete; do not call other " +
              "tools now.",
          },
        ],
        details: { reply: params },
      });
    },
  };
}
