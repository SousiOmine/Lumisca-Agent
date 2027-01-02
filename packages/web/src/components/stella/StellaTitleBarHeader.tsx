import {
  IconArrowLeft,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconSearch,
} from "@tabler/icons-preact";
import { useT } from "../../i18n.ts";
import type { StellaAgentSummary } from "../../types.ts";
import { AgentAvatar } from "./AgentAvatar.tsx";

export interface StellaTitleBarHeaderProps {
  /** The agent whose conversation is open, or null before one is picked (the
   * first screen, and the phone's list). */
  agent: StellaAgentSummary | null;
  /** Return to the list. Present only at phone widths, where the list and the
   * conversation are two screens instead of two columns. */
  onBack?: () => void;
  /** Collapse or expand the desktop agent sidebar while a conversation is open.
   * Omitted on narrow screens where the list is a separate screen. */
  onToggleSidebar?: () => void;
  /** Whether the desktop agent sidebar is currently collapsed. */
  sidebarCollapsed?: boolean;
  /** Open the edit dialog for the open agent (name and picture). */
  onEditAgent: () => void;
  /** Show or hide the machine's screen. Omitted while there is nothing to
   * show (see StellaView). */
  onToggleScreen?: () => void;
  /** Whether the screen pane is showing now (the toggle's pressed state).
   * Required rather than optional: an absent `aria-pressed` is not "false"
   * to a screen reader, and the toggle is the only control that reports the
   * pane's state. */
  screenOpen: boolean;
  /** Toggle in-conversation search (present while an agent is open). */
  onToggleSearch?: () => void;
  searchOpen?: boolean;
}

/**
 * stella mode's conversation, in the window's title bar.
 *
 * The bar has room the mode was not using: code mode fills it with tabs, and
 * stella — which has no tabs by design — filled it with the app's own name,
 * a label the reader can read in the window's own frame. What belongs there
 * is the answer to "whose conversation is this", which is otherwise a second
 * strip inside the sheet saying the same thing one line lower.
 *
 * With nothing picked there is nothing to say: the app's name stood there
 * while the list was on screen, and a window already framed as Lumisca Agent
 * was naming itself twice. The bar is a drag surface and the controls' row
 * then, not a caption.
 *
 * Moving it up buys the conversation a row of height and puts the agent's
 * face and name at the top of the window, where a message app puts them. The
 * strip below is gone rather than shortened: two places saying one name is
 * the thing this replaces.
 *
 * The controls are the conversation's, not the window's: back (phone only),
 * sidebar collapse (desktop only), the agent's face (which opens the edit
 * dialog), the name, and the information panel's toggle at the right edge.
 */
export function StellaTitleBarHeader({
  agent,
  onBack,
  onToggleSidebar,
  sidebarCollapsed = false,
  onEditAgent,
  onToggleScreen,
  screenOpen,
  onToggleSearch,
  searchOpen = false,
}: StellaTitleBarHeaderProps) {
  const t = useT();
  // The caller decides: the panel is the conversation's information, and it
  // has something to say with the machine still starting (a lent folder).
  const showToggle = onToggleScreen !== undefined;

  return (
    <div className="stella-titlebar">
      {/* The two flexible ends centre the search field between them without
       * measuring anything: the left group holds the way back, the sidebar
       * toggle and the agent's face and name; the right group holds the
       * information panel's toggle. The phone layout drops the search field
       * (stella.css) and lets the left group take what it needs. */}
      <div className="stella-titlebar-start">
        {/* A phone shows one screen at a time (the list, then the
         * conversation), so the way back has to be a control on the
         * conversation rather than a column that is simply not there. */}
        {onBack !== undefined && (
          <button
            type="button"
            className="stella-back"
            onClick={onBack}
            title={t("chat.stella.backToList")}
            aria-label={t("chat.stella.backToList")}
          >
            <IconArrowLeft size={18} />
          </button>
        )}
        {onToggleSidebar !== undefined && (
          <button
            type="button"
            className={`stella-sidebar-toggle${sidebarCollapsed ? "" : " on"}`}
            onClick={onToggleSidebar}
            aria-pressed={!sidebarCollapsed}
            title={t(
              sidebarCollapsed
                ? "chat.stella.sidebar.show"
                : "chat.stella.sidebar.hide",
            )}
            aria-label={t(
              sidebarCollapsed
                ? "chat.stella.sidebar.show"
                : "chat.stella.sidebar.hide",
            )}
          >
            {sidebarCollapsed ? (
              <IconLayoutSidebarLeftExpand size={16} />
            ) : (
              <IconLayoutSidebarLeftCollapse size={16} />
            )}
          </button>
        )}
        {agent !== null && (
          <>
            <button
              type="button"
              className="stella-titlebar-avatar"
              onClick={onEditAgent}
              title={t("chat.stella.agents.edit")}
              aria-label={t("chat.stella.agents.edit")}
            >
              <AgentAvatar
                agentId={agent.id}
                name={agent.name}
                icon={agent.icon}
                size={24}
              />
            </button>
            <h1 className="stella-titlebar-name">{agent.name}</h1>
          </>
        )}
      </div>
      {onToggleSearch !== undefined && (
        <button
          type="button"
          className={`stella-search-toggle${searchOpen ? " on" : ""}`}
          onClick={onToggleSearch}
          aria-pressed={searchOpen}
          title={t("chat.stella.search.open")}
          aria-label={t("chat.stella.search.open")}
        >
          <IconSearch size={16} />
          <span className="stella-search-toggle-label">
            {t("chat.stella.search.placeholder")}
          </span>
          <kbd className="stella-search-toggle-kbd">Ctrl K</kbd>
        </button>
      )}
      <div className="stella-titlebar-end">
        {showToggle && (
          <button
            type="button"
            className={`stella-screen-toggle${screenOpen ? " on" : ""}`}
            onClick={onToggleScreen}
            aria-pressed={screenOpen}
            title={t(
              screenOpen
                ? "chat.stella.machine.hideScreen"
                : "chat.stella.machine.showScreen",
            )}
            aria-label={t(
              screenOpen
                ? "chat.stella.machine.hideScreen"
                : "chat.stella.machine.showScreen",
            )}
          >
            {/* The picture follows the panel's state: an open pane carries the
             * arrow that pushes it shut, and a closed one the arrow that pulls
             * it out. One picture for both states left the 1px border as the
             * only difference, which is not readable at a glance. Both are the
             * same window with a right sidebar, so the pair still names what
             * the button shows. */}
            {screenOpen ? (
              <IconLayoutSidebarRightCollapse size={16} />
            ) : (
              <IconLayoutSidebarRightExpand size={16} />
            )}
          </button>
        )}
      </div>
    </div>
  );
}
