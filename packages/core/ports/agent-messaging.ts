/**
 * The seam between the primary agent's messaging tools and the service that
 * delivers their messages.
 *
 * Only an agent the installation designated as primary is offered the tools;
 * the host checks that rule again so a stale tool definition can never send
 * as a non-primary agent.
 */

export interface AgentRosterEntry {
  id: string;
  name: string;
  /** What the agent is for, in the user's words. */
  role: string;
}

export interface AgentMessagingHost {
  /** Whether `agentId` is the installation's primary agent right now. */
  isPrimary(agentId: string): boolean;
  /** The other enabled agents the agent may message, oldest first. */
  roster(agentId: string): AgentRosterEntry[];
  /** Queue a message to the agent named by id or name and return the
   * resolved recipient. Delivery happens asynchronously; a failure reaches
   * the sender as a model-only reply notification. */
  messageAgent(
    fromAgentId: string,
    to: string,
    message: string,
  ): AgentRosterEntry;
}
