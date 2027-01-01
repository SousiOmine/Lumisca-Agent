/**
 * The primary agent's tools for reaching the other agents of the
 * installation.
 *
 * The exchange lives in the receiver's conversation: the recipient sees the
 * message as a message from this agent, and its reply comes back later as a
 * model-only notification. The sender's conversation does not draw either
 * side, so these tools return immediately and leave the rest to the host.
 */
import { CoreError } from "../errors.ts";
import type { AgentMessagingHost } from "../ports/agent-messaging.ts";
import { object, string, type Tool, type ToolResult } from "../ports/tool.ts";
import { TOOL_LIST_AGENTS, TOOL_MESSAGE_AGENT } from "../shared/mod.ts";

const ACCEPTED_MESSAGE_MAX_CHARS = 16_000;
const ROSTER_ROLE_MAX_CHARS = 600;

const listAgentsSchema = object({});

const messageAgentSchema = object({
  to: string(
    "The other agent's name or id, from list_agents. Only enabled agents other than this one can be messaged.",
  ),
  message: string(
    "The message to send. The other agent does not see this conversation, so include every fact and instruction it needs.",
  ),
});

/** Build the primary agent's messaging tools. */
export function createAgentMessagingTools(
  host: AgentMessagingHost,
  selfAgentId: string,
): Tool[] {
  const listAgents: Tool<typeof listAgentsSchema> = {
    name: TOOL_LIST_AGENTS,
    label: "List Agents",
    description:
      "List the other enabled agents you can message: each one's id, name, " +
      "and what it is for. Only the primary agent can message other agents.",
    parameters: listAgentsSchema,
    execute: (): Promise<ToolResult> => {
      const agents = host.roster(selfAgentId);
      const text =
        agents.length === 0
          ? "No other enabled agents are available."
          : agents
              .map((agent) => {
                const role =
                  agent.role.length > ROSTER_ROLE_MAX_CHARS
                    ? `${agent.role.slice(0, ROSTER_ROLE_MAX_CHARS)}…`
                    : agent.role;
                return `- ${agent.name} (id: ${agent.id}): ${role}`;
              })
              .join("\n");
      return Promise.resolve({
        content: [{ type: "text", text }],
        details: { agents },
      });
    },
  };

  const messageAgent: Tool<typeof messageAgentSchema> = {
    name: TOOL_MESSAGE_AGENT,
    label: "Message Agent",
    description:
      "Send a message to another agent by name or id. It is delivered to " +
      "that agent's conversation and starts or steers its turn; the reply " +
      "arrives later as a notification. Use list_agents first when you are " +
      "not sure of the name. Only the primary agent can send these messages.",
    parameters: messageAgentSchema,
    execute: (_toolCallId, params): Promise<ToolResult> => {
      if (!host.isPrimary(selfAgentId)) {
        throw new CoreError(
          "Only the primary agent can message other agents",
          "forbidden",
        );
      }
      const text = params.message.trim();
      if (text.length === 0) {
        throw new CoreError("message must not be empty", "invalid");
      }
      if (text.length > ACCEPTED_MESSAGE_MAX_CHARS) {
        throw new CoreError(
          `message is ${text.length} characters; the limit is ${ACCEPTED_MESSAGE_MAX_CHARS}. Shorten it or point to a file.`,
          "invalid",
        );
      }
      const target = host.messageAgent(selfAgentId, params.to, text);
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: `Message sent to ${target.name}. Its reply will arrive later as a notification.`,
          },
        ],
        details: { to: target },
      });
    },
  };

  return [listAgents, messageAgent];
}
