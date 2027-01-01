import {
  mergeAgentRows,
  withAgentPreview,
  withAgentRow,
} from "@lumisca/core/shared";
import { useCallback, useEffect, useState } from "preact/hooks";
import { api } from "../api.ts";
import { connectStellaAgentListEvents } from "../api-stella.ts";
import { describeError, useT } from "../i18n.ts";
import type {
  StellaAgent,
  StellaAgentListEvent,
  StellaAgentSummary,
  StellaPreview,
} from "../types.ts";
import { createStreamController } from "./useStreamController.ts";
import { NEVER, useVisibleInterval } from "./useVisibleInterval.ts";

/** How often the agent list is re-read while the page is visible.
 *
 * The list's stream (below) is what moves a row when something is said in a
 * conversation this client is not looking at; this read is the fallback for
 * whatever no event announces. It is the only path while the socket is down,
 * and the one that re-orders rows after a listing the stream did not cause.
 * Nothing runs while the page is hidden (see useVisibleInterval) — nobody is
 * reading it. */
const AGENT_LIST_REFRESH_MS = 30_000;

/**
 * The sidebar's rows and the four things a caller does to them: re-read the
 * list, take one row the server just answered, fold the open conversation's
 * newest entry into its row, and switch an agent on or off.
 *
 * Which conversation is open is not this hook's business — the address names
 * it (see useStella) — so a list that arrives decides only what the sidebar
 * draws. `setError` is the failure line the hook's caller answers with: a
 * list read that fails is said there, and a read that succeeds clears it.
 */
export type StellaAgentList = {
  /** The rows, newest message first (see compareAgentRows). */
  agents: StellaAgentSummary[];
  /** The first read is in flight, so the list is empty because it is on its
   * way rather than because there is nothing. */
  agentsLoading: boolean;
  reloadAgents: () => void;
  applyAgent: (agent: StellaAgent) => void;
  /** Replace one row's unread count (the read receipt's answer). */
  applyAgentUnread: (agentId: string, unread: number) => void;
  setAgentEnabled: (id: string, enabled: boolean) => Promise<void>;
  /** Make `id` the primary agent, or clear the primary with null. */
  setAgentPrimary: (id: string | null) => Promise<void>;
  /** Put the open conversation's newest entry into that agent's row, so the
   * row moves when something is said instead of up to a refresh later. */
  applyAgentPreview: (agentId: string, preview: StellaPreview) => void;
};

export function useStellaAgents(
  enabled: boolean,
  setError: (failure: string | null) => void,
): StellaAgentList {
  const t = useT();
  const [agents, setAgents] = useState<StellaAgentSummary[]>([]);
  /** Whether the first read of the list has settled (a failure counts: the
   * list is then known to be empty). `agentsLoading` is derived from it, so
   * the very first paint already says "reading" instead of flashing the
   * empty state for a frame. */
  const [agentsSettled, setAgentsSettled] = useState(false);
  const [agentsVersion, setAgentsVersion] = useState(0);

  const reloadAgents = useCallback(() => {
    setAgentsVersion((version) => version + 1);
  }, []);

  /** Take the row the server answered. An edit keeps the row's own preview
   * and place; a create adds a row that has said nothing yet. In both cases
   * the list is the answer's, not a re-read's — see withAgentRow. */
  const applyAgent = useCallback((agent: StellaAgent) => {
    setAgents((current) => withAgentRow(current, agent));
  }, []);

  const applyAgentPreview = useCallback(
    (agentId: string, preview: StellaPreview) => {
      setAgents((current) => withAgentPreview(current, agentId, preview));
    },
    [],
  );

  const applyAgentUnread = useCallback((agentId: string, unread: number) => {
    setAgents((current) => {
      const row = current.find((agent) => agent.id === agentId);
      return row === undefined
        ? current
        : withAgentPreview(current, agentId, row.preview, unread);
    });
  }, []);

  const setAgentEnabled = useCallback(
    async (id: string, enabled: boolean): Promise<void> => {
      // The answer carries the row: the list moves it under the fold, and
      // the open conversation's effect re-runs because its agent's state
      // changed (see the open effect's dependencies).
      applyAgent(await api.updateStellaAgent(id, { enabled }));
    },
    [applyAgent],
  );

  const setAgentPrimary = useCallback(
    async (id: string | null): Promise<void> => {
      const { agents: list } = await api.setStellaPrimary(id);
      setAgents((current) => mergeAgentRows(current, list));
    },
    [],
  );

  // The agent list: read when stella becomes the mode, after a change, and on
  // the refresh timer below. Nothing here picks a conversation — the address
  // does (see the module comment), so a list that arrives decides only what
  // the sidebar draws.
  useEffect(() => {
    if (!enabled) {
      setAgents([]);
      setAgentsSettled(false);
      return;
    }
    let disposed = false;
    void (async () => {
      try {
        const { agents: list } = await api.getStellaAgents();
        if (disposed) return;
        // Folded into what the list holds rather than replacing it: a read
        // that was in flight when a message landed would otherwise put that
        // row back (see mergeAgentRows).
        setAgents((current) => mergeAgentRows(current, list));
        setError(null);
      } catch (failure) {
        if (!disposed) setError(describeError(failure, t));
      } finally {
        // Settled either way: a failed read leaves an empty list, and the
        // empty state is then the truth.
        if (!disposed) setAgentsSettled(true);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [enabled, agentsVersion, t, setError]);

  // The list's own event stream: a message in a conversation this client is
  // not looking at, a rename made in another window, a routine's post. The
  // socket is one for the whole list (the conversation's stream carries one
  // conversation, and these rows are all of them), and it sends whole rows
  // or the whole list — see core/shared/stella-agents-wire.ts.
  useEffect(() => {
    if (!enabled) return;
    let closed = false;
    /** Whether a socket was open before this one. The first open is not a
     * reconnect: the read above is already in flight, and a second read of
     * every agent's preview would only repeat it. */
    let connected = false;
    const stream = createStreamController<StellaAgentListEvent>({
      stopped: () => closed,
      connect: ({ onEvent, onClose, onOpen }) =>
        connectStellaAgentListEvents(onEvent, onClose, onOpen),
      onEvent: (event) => {
        if (event.type === "agents") {
          setAgents((current) => mergeAgentRows(current, event.agents));
          return;
        }
        setAgents((current) =>
          withAgentPreview(current, event.agentId, event.preview, event.unread),
        );
      },
      onClose: () => {
        connected = false;
      },
      onOpen: () => {
        // Nothing is replayed: a message that landed while the socket was
        // down is only in the list. Re-reading on the reconnect is what
        // closes that gap.
        if (connected) reloadAgents();
        connected = true;
      },
    });
    stream.connect();
    return () => {
      closed = true;
      stream.close();
    };
  }, [enabled, reloadAgents]);

  // The fallback under the stream: a row can change without an event (an
  // ordering the list read produces, a change the server does not announce),
  // and a re-read is cheap (a bounded read per agent, see stella/previews.ts).
  useVisibleInterval(reloadAgents, enabled ? AGENT_LIST_REFRESH_MS : NEVER, {
    immediate: false,
  });

  return {
    agents,
    // Only the very first read counts: a 30-second refresh replaces rows that
    // are already on screen, and swapping them for "Loading…" would take real
    // content away to say nothing new.
    agentsLoading: enabled && !agentsSettled,
    reloadAgents,
    applyAgent,
    applyAgentPreview,
    applyAgentUnread,
    setAgentEnabled,
    setAgentPrimary,
  };
}
