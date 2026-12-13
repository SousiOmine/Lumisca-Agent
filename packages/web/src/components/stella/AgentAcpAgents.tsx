import { errorMessage } from "@lumisca/core/shared";
import { IconRefresh } from "@tabler/icons-preact";
import { useEffect, useState } from "preact/hooks";
import { api } from "../../api.ts";
import { useT } from "../../i18n.ts";
import type { AcpAgentView } from "../../types.ts";

export interface AgentAcpAgentsProps {
  /** The agent whose registrations this panel shows. */
  agentId: string;
}

/**
 * The ACP agents one stella conversation may delegate to, read-only.
 *
 * The registrations belong to the open agent and are changed from the
 * conversation with acp_register and acp_remove. The panel therefore only
 * reads and refreshes: an edit control here would be a second, silent path
 * into a registry the agent owns.
 */
export function AgentAcpAgents({ agentId }: AgentAcpAgentsProps) {
  const t = useT();
  const [agents, setAgents] = useState<AcpAgentView[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A conversation switch must not draw the previous agent's registrations:
    // the answer is dropped rather than applied to the new agent.
    let current = true;
    setLoading(true);
    setError(null);
    api
      .getAgentAcpAgents(agentId)
      .then((next) => {
        if (current) setAgents(next);
      })
      .catch((caught: unknown) => {
        if (current) setError(errorMessage(caught));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [agentId]);

  const reload = () => {
    setLoading(true);
    setError(null);
    api
      .getAgentAcpAgents(agentId)
      .then(setAgents)
      .catch((caught: unknown) => setError(errorMessage(caught)))
      .finally(() => setLoading(false));
  };

  if (loading && agents === null) {
    return <p className="stella-acp-note">{t("common.loading")}</p>;
  }
  if (error !== null) {
    return <p className="stella-acp-note stella-acp-note-error">{error}</p>;
  }
  if (agents === null) return null;

  return (
    <div className="stella-acp">
      {agents.length === 0 && (
        <p className="stella-acp-note">{t("chat.stella.agentAcp.empty")}</p>
      )}
      {agents.length > 0 && (
        <div className="stella-acp-group">
          <ul className="stella-acp-list">
            {agents.map((agent) => (
              <AcpRow key={agent.id} agent={agent} />
            ))}
          </ul>
          <p className="stella-acp-note">{t("chat.stella.agentAcp.hint")}</p>
        </div>
      )}
      <button
        type="button"
        className="stella-settings-toggle stella-acp-refresh"
        onClick={reload}
        disabled={loading}
      >
        <IconRefresh size={14} />
        <span>{t("common.reload")}</span>
      </button>
    </div>
  );
}

export interface AcpRowProps {
  agent: AcpAgentView;
}

/** One registration: its name, command, handshake state and permission
 * policy. Presentational so every state can be rendered without a fetch. */
export function AcpRow({ agent }: AcpRowProps) {
  const t = useT();
  const status =
    agent.auth === "required"
      ? t("chat.stella.agentAcp.needsAuth")
      : agent.lastError !== undefined
        ? t("chat.stella.agentAcp.failed")
        : agent.auth === "ok"
          ? t("chat.stella.agentAcp.verified")
          : t("chat.stella.agentAcp.unverified");
  const permission =
    agent.permission === "allow"
      ? t("chat.stella.agentAcp.permissionAllow")
      : agent.permission === "ask"
        ? t("chat.stella.agentAcp.permissionAsk")
        : t("chat.stella.agentAcp.permissionDeny");
  const failed = agent.auth !== "required" && agent.lastError !== undefined;
  const command = [agent.command, ...agent.args].join(" ");
  return (
    <li className="stella-acp-row" title={agent.lastError}>
      <span className="stella-acp-name">{agent.name}</span>
      <span className="stella-acp-status stella-acp-command" title={command}>
        {command}
      </span>
      <span
        className={
          failed
            ? "stella-acp-status stella-acp-status-error"
            : "stella-acp-status"
        }
      >
        {status}
      </span>
      <span className="stella-acp-status">{permission}</span>
      {(agent.capabilities?.resume === true ||
        agent.capabilities?.loadSession === true) && (
        <span className="stella-acp-status">
          {t("chat.stella.agentAcp.resumable")}
        </span>
      )}
    </li>
  );
}
