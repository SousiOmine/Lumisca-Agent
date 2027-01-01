/**
 * Messages between the installation's primary agent and the other stella
 * agents.
 *
 * The exchange lives in the RECEIVER's conversation: the primary's message
 * is injected there as an "agent" notification (shown as a message from the
 * primary), and when that agent's turn ends its reply is injected back into
 * the primary as a model-only "agent_reply" notification. The sender's
 * conversation never draws either side, so the primary's chat remains the
 * user's and the primary's own words. Delivery is asynchronous: the tool
 * returns as soon as the message is queued, and a failure comes back as a
 * reply notification instead of throwing into the sender's turn.
 */

import type { SessionPool } from "../agent/pool.ts";
import { conversationEntriesOf } from "../agent/stella-stream.ts";
import type { NotificationPayload } from "../ai/notification.ts";
import type { SessionInfo } from "../domain/session.ts";
import { CoreError, errorMessage } from "../errors.ts";
import { createLogger } from "../log.ts";
import type {
  AgentMessagingHost,
  AgentRosterEntry,
} from "../ports/agent-messaging.ts";
import type { SessionRepo } from "../session/repo.ts";
import type { StellaAgent, StellaAgentRepo } from "../stella/agents.ts";

const log = createLogger("agent-messaging");

interface PendingReply {
  senderId: string;
  /** Only messages newer than this are the reply to this request. */
  since: number;
}

export class AgentMessagingService implements AgentMessagingHost {
  /** One pending request per recipient session: only the primary sends, so
   * all requests a recipient is answering come from the same sender. A map
   * in memory is enough: a run that survives a restart has already lost its
   * pending reply, and the message itself stays in the recipient's
   * conversation. */
  private readonly pending = new Map<string, PendingReply>();
  /** Serialize delivery per agent so two quick messages arrive in order. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly deps: {
      agents: StellaAgentRepo;
      sessions: SessionRepo;
      pool: SessionPool;
      isPrimary(agentId: string): boolean;
      getOrCreateStellaSession(agentId: string): Promise<SessionInfo>;
      ensureStellaReady(agentId: string): Promise<void>;
      ensureStellaSkills(agentId: string): Promise<void>;
    },
  ) {}

  isPrimary(agentId: string): boolean {
    return this.deps.isPrimary(agentId);
  }

  roster(selfAgentId: string): AgentRosterEntry[] {
    return this.deps.agents
      .list()
      .filter((agent) => agent.id !== selfAgentId && agent.disabledAt === null)
      .map((agent) => ({ id: agent.id, name: agent.name, role: agent.role }));
  }

  messageAgent(
    fromAgentId: string,
    to: string,
    message: string,
  ): AgentRosterEntry {
    if (!this.deps.isPrimary(fromAgentId)) {
      throw new CoreError(
        "Only the primary agent can message other agents",
        "forbidden",
      );
    }
    const sender = this.deps.agents.get(fromAgentId);
    if (sender === undefined) {
      throw new CoreError(`Agent not found: ${fromAgentId}`, "not_found");
    }
    const target = this.resolveTarget(to, fromAgentId);
    const text = message.trim();
    if (text.length === 0) {
      throw new CoreError("message must not be empty", "invalid");
    }
    this.enqueue(target.id, () => this.deliverIncoming(sender, target, text));
    return { id: target.id, name: target.name, role: target.role };
  }

  /** Called from the core's event subscription when any session's run ends:
   * answer the primary when the session had a pending message from it. */
  onAgentEnd(sessionId: string): void {
    const request = this.pending.get(sessionId);
    if (request === undefined) return;
    this.pending.delete(sessionId);
    const session = this.deps.sessions.get(sessionId);
    const recipientId = session?.personaId;
    if (recipientId === undefined) return;
    const recipient = this.deps.agents.get(recipientId);
    const name = recipient?.name ?? "agent";
    const text =
      this.replyTextOf(sessionId, request.since) ??
      `${name} ended its turn without a reply.`;
    void this.deliverToAgent(request.senderId, {
      kind: "agent_reply",
      title: `[Reply from ${name}]`,
      body: text,
      status: "neutral",
      fromAgent: { id: recipientId, name },
    });
  }

  private resolveTarget(to: string, selfId: string): StellaAgent {
    const wanted = to.trim();
    if (wanted.length === 0) {
      throw new CoreError("to must name an agent", "invalid");
    }
    const agents = this.deps.agents.list();
    const byId = agents.find((agent) => agent.id === wanted);
    const matches =
      byId === undefined
        ? agents.filter(
            (agent) => agent.name.toLowerCase() === wanted.toLowerCase(),
          )
        : [byId];
    if (matches.length === 0) {
      throw new CoreError(
        `Agent not found: ${to}. Use list_agents to see the available agents.`,
        "not_found",
      );
    }
    if (matches.length > 1) {
      throw new CoreError(
        `More than one agent is named "${to}": use its id instead.`,
        "conflict",
      );
    }
    const target = matches[0]!;
    if (target.id === selfId) {
      throw new CoreError("An agent cannot message itself", "invalid");
    }
    if (target.disabledAt !== null) {
      throw new CoreError(
        `Agent ${target.name} is switched off and cannot receive messages`,
        "conflict",
      );
    }
    return target;
  }

  private async deliverIncoming(
    sender: StellaAgent,
    target: StellaAgent,
    text: string,
  ): Promise<void> {
    try {
      const session = await this.deps.getOrCreateStellaSession(target.id);
      await this.deps.ensureStellaReady(target.id);
      await this.deps.ensureStellaSkills(target.id);
      const agent = this.deps.pool.require(session.id);
      this.pending.set(session.id, {
        senderId: sender.id,
        since: Date.now(),
      });
      agent.injectNotification({
        kind: "agent",
        title: `[Message from ${sender.name}]`,
        body: text,
        status: "neutral",
        fromAgent: { id: sender.id, name: sender.name },
      });
    } catch (error) {
      log.error(`could not deliver a message to ${target.name}`, error);
      void this.deliverToAgent(sender.id, {
        kind: "agent_reply",
        title: `[Could not message ${target.name}]`,
        body: errorMessage(error),
        status: "error",
        fromAgent: { id: target.id, name: target.name },
      });
    }
  }

  private async deliverToAgent(
    agentId: string,
    payload: NotificationPayload,
  ): Promise<void> {
    try {
      const session = await this.deps.getOrCreateStellaSession(agentId);
      await this.deps.ensureStellaReady(agentId);
      await this.deps.ensureStellaSkills(agentId);
      this.deps.pool.require(session.id).injectNotification(payload);
    } catch (error) {
      log.error(`could not deliver ${payload.kind} to ${agentId}`, error);
    }
  }

  /** The recipient's own words since the message arrived: the final reply
   * and anything it sent with send_chat, without the incoming message
   * itself. */
  private replyTextOf(sessionId: string, since: number): string | null {
    const agent = this.deps.pool.get(sessionId);
    if (agent === undefined) return null;
    const entries = conversationEntriesOf(agent.messages).filter(
      (entry) =>
        entry.timestamp >= since &&
        entry.role === "assistant" &&
        entry.fromAgent === undefined,
    );
    const text = entries
      .map((entry) => entry.text.trim())
      .filter((part) => part.length > 0)
      .join("\n\n");
    return text.length > 0 ? text : null;
  }

  private enqueue(targetId: string, job: () => Promise<void>): void {
    const previous = this.queues.get(targetId) ?? Promise.resolve();
    const next = previous.then(job, job).catch((error) => {
      log.error("agent message delivery failed", error);
    });
    this.queues.set(targetId, next);
    void next.finally(() => {
      if (this.queues.get(targetId) === next) this.queues.delete(targetId);
    });
  }
}
