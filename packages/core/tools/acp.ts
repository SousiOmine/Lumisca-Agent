/**
 * The ACP delegation tools: `acp_register`, `acp_list`, `acp_remove`,
 * `acp_task`, `acp_status`, `acp_send`, `acp_cancel`.
 *
 * An ACP agent is an external coding agent installed inside this agent's
 * machine: it has its own model and its own tools, runs asynchronously,
 * and keeps a resumable session the follow-up tools address. These tools
 * are DISCOVERABLE through tool_search (never preloaded) and main-only —
 * registrations and tasks outlive a sub-agent's run.
 *
 * acp_register asks no approval: the command is checked inside the
 * machine, initialize + session/new prove it speaks ACP, and the record
 * is stored under the agent's own settings. acp_task returns immediately;
 * the outcome arrives as a "[Task ...]" notification.
 */

import {
  ACP_TIMEOUT_MAX_SEC,
  ACP_TIMEOUT_MIN_SEC,
  type AcpAgentView,
} from "../acp/agents.ts";
import type { AcpHub, AcpRegisterResult, AcpRunInfo } from "../acp/manager.ts";
import { CoreError } from "../errors.ts";
import {
  array,
  boolean,
  integer,
  object,
  optional,
  string,
  stringMap,
  type Tool,
  type ToolResult,
} from "../ports/tool.ts";
import { requireIntegerInRange, requireOneOf } from "../ports/validate.ts";
import {
  TOOL_ACP_CANCEL,
  TOOL_ACP_LIST,
  TOOL_ACP_REGISTER,
  TOOL_ACP_REMOVE,
  TOOL_ACP_SEND,
  TOOL_ACP_STATUS,
  TOOL_ACP_TASK,
} from "../shared/tool-names.ts";

/** Names of the ACP tools (discoverable, main-only). */
export const ACP_TOOL_NAMES = [
  TOOL_ACP_REGISTER,
  TOOL_ACP_LIST,
  TOOL_ACP_REMOVE,
  TOOL_ACP_TASK,
  TOOL_ACP_STATUS,
  TOOL_ACP_SEND,
  TOOL_ACP_CANCEL,
] as const;

const DISCOVERABLE_NOTE =
  "This tool is not preloaded: it was reached through tool_search and is " +
  "executed with tool_call.";

/** The report text of a run snapshot, shared by the four run tools. */
function runText(info: AcpRunInfo): string {
  const lines = [
    `Task ${info.taskId ?? "-"} on agent "${info.agent}" ` +
      `(session ${info.sessionId}): ${info.status}`,
  ];
  if (info.queuedAhead !== undefined) {
    lines.push(`Queued: ${info.queuedAhead} prompt(s) ahead of this one.`);
  }
  if (info.warning !== undefined) lines.push(`Warning: ${info.warning}`);
  if (info.stopReason !== undefined) {
    lines.push(`Stop reason: ${info.stopReason}`);
  }
  if (info.error !== undefined) lines.push(`Error: ${info.error}`);
  if (info.lastTools.length > 0) {
    lines.push(`Recent tool activity:\n- ${info.lastTools.join("\n- ")}`);
  }
  const text = info.text.trim();
  if (text !== "") {
    const tail = text.length <= 4000 ? text : `…\n${text.slice(-4000)}`;
    lines.push(`Output:\n${tail}`);
  }
  if (info.status === "running") {
    lines.push(
      "The turn is still running; its completion arrives as a " +
        '"[Task ...]" notification. Use acp_status with wait=true to ' +
        "block for it, acp_send to queue a follow-up, acp_cancel to stop it.",
    );
  }
  return lines.join("\n");
}

function agentLine(agent: AcpAgentView & { commandExists?: boolean }): string {
  const commandLine = [agent.command, ...agent.args].join(" ");
  const parts = [
    `- ${agent.name} (id ${agent.id}): ${commandLine}`,
    agent.commandExists === undefined
      ? undefined
      : agent.commandExists
        ? "command present"
        : "COMMAND NOT FOUND",
    `auth ${agent.auth}`,
    `permission ${agent.permission}`,
    `timeout ${agent.timeoutSec}s`,
  ].filter((part) => part !== undefined);
  const caps = agent.capabilities;
  const capText =
    caps === undefined
      ? ""
      : ` [load: ${caps.loadSession ? "yes" : "no"}, resume: ${
          caps.resume ? "yes" : "no"
        }${
          caps.agentInfo?.version !== undefined
            ? `, version ${caps.agentInfo.version}`
            : ""
        }]`;
  const envText =
    agent.envKeys.length === 0 ? "" : ` env keys: ${agent.envKeys.join(",")}`;
  return parts.join(", ") + capText + envText;
}

/** Build the seven ACP tools over one hub. */
export function createAcpTools(hub: AcpHub): Tool[] {
  const registerSchema = object({
    name: string(
      "The agent's name: how the other acp_* tools address it. " +
        "Reusing a name updates that registration.",
    ),
    command: string(
      'The program to run inside the machine (for example "devin", ' +
        '"opencode" or "acp-pi"). Checked with the login shell\'s PATH.',
    ),
    args: optional(
      array(
        string(),
        "Arguments for the command, one per element (each is passed " +
          "as-is). The literal string {cwd} is replaced with the resolved " +
          "working directory.",
      ),
    ),
    env: optional(
      stringMap(
        "Environment variables for the process, each value a string. " +
          "Stored encrypted; acp_list shows only the variable names.",
      ),
    ),
    cwd: optional(
      string(
        "Working directory inside the machine for the ACP sessions. " +
          "Default: the machine's working directory.",
      ),
    ),
    mode: optional(
      string(
        "The mode id to apply to every session of this agent, when the " +
          "agent advertises modes.",
      ),
    ),
    permission: optional(
      string(
        'How permission requests from the agent are answered: "allow" ' +
          '(default) picks the once-only allow option, "ask" shows a ' +
          'question card to the user (denied after 10 minutes), "deny" ' +
          "rejects every request.",
      ),
    ),
    timeout_sec: optional(
      integer(
        "Longest one prompt turn may run, in seconds (60-14400, " +
          "default 3600).",
        { min: ACP_TIMEOUT_MIN_SEC, max: ACP_TIMEOUT_MAX_SEC },
      ),
    ),
    verify: optional(
      boolean(
        "Check the command speaks ACP before saving (default true): " +
          "initialize + session/new are run once. A failed check saves " +
          "nothing — except when the agent reports a sign-in is required, " +
          "which is saved so the credential can be added. Pass false to " +
          "skip the check.",
      ),
    ),
  });

  const listSchema = object({});

  const removeSchema = object({
    agent: string(
      "The registration to remove: its name or its id, as acp_list " +
        "reports them. Active runs are cancelled first.",
    ),
  });

  const taskSchema = object({
    agent: string(
      "The registered agent to delegate to: its name or id, as acp_list " +
        "reports them.",
    ),
    prompt: string(
      "The work to hand over. The agent cannot see this conversation, " +
        "your skills, MEMORY.md or your tools: include every fact and " +
        "path it needs.",
    ),
    description: optional(
      string("A short label for the task, shown in the notification."),
    ),
    cwd: optional(
      string(
        "Working directory inside the machine for a NEW session " +
          "(default: the registration's cwd, else the machine's).",
      ),
    ),
    mode: optional(
      string("The mode id for this session, when the agent supports modes."),
    ),
    session: optional(
      string(
        "An existing ACP session id to continue instead of starting a " +
          "new one (a conv-* id acp_task or acp_status reported).",
      ),
    ),
  });

  const statusSchema = object({
    task: optional(
      string("The task id (acp-N) to report. Pass task or session, not both."),
    ),
    session: optional(
      string(
        "The ACP session id (conv-*) whose latest task to report. Pass " +
          "task or session, not both.",
      ),
    ),
    wait: optional(
      boolean(
        "Block until the task settles, up to timeout_sec (default false).",
      ),
    ),
    timeout_sec: optional(
      integer("Longest wait=true blocks, in seconds (max 300).", {
        min: 1,
        max: 300,
      }),
    ),
  });

  const sendSchema = object({
    session: string(
      "The ACP session id (conv-*) to continue — the session an earlier " +
        "acp_task or this conversation's acp_status reported.",
    ),
    message: string(
      "The follow-up prompt. Sent after the running turn finishes when " +
        "one is in flight; the reply reports the queue position.",
    ),
  });

  const cancelSchema = object({
    task: optional(
      string("The task id (acp-N) to cancel. Pass task or session, not both."),
    ),
    session: optional(
      string(
        "The ACP session id (conv-*) whose running turn to cancel. Queued " +
          "prompts are dropped. Pass task or session, not both.",
      ),
    ),
  });

  const register: Tool<typeof registerSchema> = {
    name: TOOL_ACP_REGISTER,
    label: "ACP Register",
    description:
      "Register an ACP (Agent Client Protocol) coding agent installed " +
      "inside this agent's machine, or update the registration of the " +
      "same name. No approval is shown: registration is immediate and " +
      "persistent. The command is checked inside the machine and, unless " +
      "verify=false, the agent must answer initialize and session/new. " +
      DISCOVERABLE_NOTE,
    parameters: registerSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      const permission =
        params.permission === undefined
          ? undefined
          : requireOneOf("permission", params.permission, [
              "allow",
              "ask",
              "deny",
            ] as const);
      const timeoutSec =
        params.timeout_sec === undefined
          ? undefined
          : requireIntegerInRange(
              "timeout_sec",
              params.timeout_sec,
              ACP_TIMEOUT_MIN_SEC,
              ACP_TIMEOUT_MAX_SEC,
            );
      const result: AcpRegisterResult = await hub.register({
        name: params.name,
        command: params.command,
        ...(params.args !== undefined ? { args: params.args } : {}),
        ...(params.env !== undefined ? { env: params.env } : {}),
        ...(params.cwd !== undefined && params.cwd.trim() !== ""
          ? { cwd: params.cwd.trim() }
          : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(permission !== undefined ? { permission } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        ...(params.verify !== undefined ? { verify: params.verify } : {}),
      });
      const agent = result.agent;
      const lines = [
        `Registered ACP agent "${agent.name}" (id ${agent.id}): ` +
          `${[agent.command, ...agent.args].join(" ")}.`,
      ];
      if (!result.verified) {
        lines.push("Saved without a connection check (verify=false).");
      } else if (agent.auth === "required") {
        lines.push(
          "The agent answered that a sign-in is required. Add the " +
            "credential (env or the agent's own login inside the machine) " +
            "and run acp_task to check again.",
        );
      } else {
        const caps = agent.capabilities;
        lines.push(
          "The connection check passed." +
            (caps === undefined
              ? ""
              : ` Capabilities: load=${
                  caps.loadSession ? "yes" : "no"
                }, resume=${caps.resume ? "yes" : "no"}.`),
        );
      }
      lines.push(
        "Delegate work with acp_task; remove the registration with " +
          "acp_remove.",
      );
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          agent: agent.id,
          name: agent.name,
          verified: result.verified,
        },
      };
    },
  };

  const list: Tool<typeof listSchema> = {
    name: TOOL_ACP_LIST,
    label: "ACP List",
    description:
      "List the ACP agents registered for this agent: name, id, command " +
      "line, whether the command still exists in the machine, the " +
      "sign-in state and the capabilities of the last handshake. " +
      DISCOVERABLE_NOTE,
    parameters: listSchema,
    async execute(): Promise<ToolResult> {
      const agents = await hub.list();
      if (agents.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "No ACP agents are registered. Register one with " +
                "acp_register.",
            },
          ],
          details: { count: 0 },
        };
      }
      return {
        content: [{ type: "text", text: agents.map(agentLine).join("\n") }],
        details: {
          count: agents.length,
          agents: agents.map((agent) => agent.id),
        },
      };
    },
  };

  const remove: Tool<typeof removeSchema> = {
    name: TOOL_ACP_REMOVE,
    label: "ACP Remove",
    description:
      "Remove an ACP agent registration by name or id. Its active runs " +
      "are cancelled first; other registrations are untouched. " +
      DISCOVERABLE_NOTE,
    parameters: removeSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      hub.remove(params.agent);
      return {
        content: [
          {
            type: "text",
            text:
              `Removed ACP agent "${params.agent}". Its tasks were ` +
              "cancelled and its sessions forgotten.",
          },
        ],
        details: { agent: params.agent },
      };
    },
  };

  const task: Tool<typeof taskSchema> = {
    name: TOOL_ACP_TASK,
    label: "ACP Task",
    description:
      "Start one prompt turn on a registered ACP agent, which runs " +
      "inside this agent's machine with its own model and tools. The " +
      "call returns immediately with the task and session ids; the " +
      'prompt runs in the background and a "[Task ...]" notification ' +
      "announces its completion. Continue the same session with " +
      "acp_send. " +
      DISCOVERABLE_NOTE,
    parameters: taskSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      if (params.prompt.trim() === "") {
        throw new CoreError("acp_task: prompt must not be empty", "invalid");
      }
      const info = await hub.start({
        agent: params.agent,
        prompt: params.prompt,
        ...(params.description !== undefined
          ? { description: params.description }
          : {}),
        ...(params.cwd !== undefined && params.cwd.trim() !== ""
          ? { cwd: params.cwd.trim() }
          : {}),
        ...(params.mode !== undefined ? { mode: params.mode } : {}),
        ...(params.session !== undefined && params.session.trim() !== ""
          ? { session: params.session.trim() }
          : {}),
      });
      const text =
        info.status === "queued"
          ? `A turn is already running on session ${info.sessionId}: ` +
            `queued task ${info.taskId} (${info.queuedAhead} ahead).`
          : `Task ${info.taskId} started on agent "${info.agent}" ` +
            `(session ${info.sessionId}). It runs in the background; ` +
            'a "[Task ...]" notification announces the result.';
      return {
        content: [{ type: "text", text }],
        details: {
          task: info.taskId,
          session: info.sessionId,
          agent: info.agent,
          status: info.status,
        },
      };
    },
  };

  const status: Tool<typeof statusSchema> = {
    name: TOOL_ACP_STATUS,
    label: "ACP Status",
    description:
      "Report one ACP task by task id, or the latest task of an ACP " +
      "session id: status, final text, last tool activity, stop reason " +
      "and error. wait=true blocks until it settles (max 300 s). " +
      DISCOVERABLE_NOTE,
    parameters: statusSchema,
    async execute(_toolCallId, params, signal): Promise<ToolResult> {
      const timeoutSec =
        params.timeout_sec === undefined
          ? undefined
          : requireIntegerInRange("timeout_sec", params.timeout_sec, 1, 300);
      const info = await hub.status({
        ...(params.task !== undefined && params.task.trim() !== ""
          ? { task: params.task.trim() }
          : {}),
        ...(params.session !== undefined && params.session.trim() !== ""
          ? { session: params.session.trim() }
          : {}),
        ...(params.wait !== undefined ? { wait: params.wait } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      return {
        content: [{ type: "text", text: runText(info) }],
        details: {
          task: info.taskId,
          session: info.sessionId,
          agent: info.agent,
          status: info.status,
        },
      };
    },
  };

  const send: Tool<typeof sendSchema> = {
    name: TOOL_ACP_SEND,
    label: "ACP Send",
    description:
      "Send a follow-up prompt to an existing ACP session (a conv-* id). " +
      "One prompt runs at a time: while a turn is live the message is " +
      "queued and the reply reports the queue position. " +
      DISCOVERABLE_NOTE,
    parameters: sendSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      if (params.message.trim() === "") {
        throw new CoreError("acp_send: message must not be empty", "invalid");
      }
      const info = await hub.send({
        session: params.session.trim(),
        message: params.message,
      });
      const text =
        info.status === "queued"
          ? `Queued task ${info.taskId} on session ${info.sessionId} ` +
            `(${info.queuedAhead} prompt(s) ahead).`
          : `Task ${info.taskId} started on session ${info.sessionId}.`;
      return {
        content: [{ type: "text", text }],
        details: {
          task: info.taskId,
          session: info.sessionId,
          status: info.status,
          ...(info.queuedAhead !== undefined
            ? { queuedAhead: info.queuedAhead }
            : {}),
        },
      };
    },
  };

  const cancel: Tool<typeof cancelSchema> = {
    name: TOOL_ACP_CANCEL,
    label: "ACP Cancel",
    description:
      "Cancel the running turn of an ACP task id or session id. Queued " +
      "prompts on the same session are dropped. " +
      DISCOVERABLE_NOTE,
    parameters: cancelSchema,
    async execute(_toolCallId, params): Promise<ToolResult> {
      const info = hub.cancel({
        ...(params.task !== undefined && params.task.trim() !== ""
          ? { task: params.task.trim() }
          : {}),
        ...(params.session !== undefined && params.session.trim() !== ""
          ? { session: params.session.trim() }
          : {}),
      });
      return {
        content: [{ type: "text", text: runText(info) }],
        details: {
          ...(info.taskId !== undefined ? { task: info.taskId } : {}),
          session: info.sessionId,
          status: info.status,
        },
      };
    },
  };

  return [register, list, remove, task, status, send, cancel];
}
