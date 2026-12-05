import { IconTerminal } from "@tabler/icons-preact";
import { useT } from "../i18n.ts";
import type { BackgroundView } from "../types.ts";
import { CollapsiblePanel, Fold } from "./Panel.tsx";

/** The session's running background commands (the async_bash tool). A
 * settled command disappears from the panel: its completion lands in the
 * chat as a notification. The disappearance folds rather than teleporting
 * (see Fold). */
export function BackgroundPanel({ commands }: { commands: BackgroundView[] }) {
  const t = useT();
  const running = commands.filter((c) => c.state === "running");
  const open = running.length > 0;
  return (
    <Fold open={open}>
      {open && (
        <CollapsiblePanel
          kind="background-panel"
          icon={<IconTerminal size={14} />}
          title={t("panels.background.title")}
          detail={running[0]?.command}
          summary={`${running.length} running`}
        >
          {running.map((command) => (
            <div key={command.commandId} className="background-item">
              <div className="background-head">
                <span className="background-mark">▶</span>
                <span className="background-name" title={command.command}>
                  {command.command}
                </span>
                <span className="background-meta">pid {command.pid}</span>
              </div>
              {command.liveText.length > 0 && (
                <pre className="background-live">
                  {command.liveText.slice(-400)}
                </pre>
              )}
            </div>
          ))}
        </CollapsiblePanel>
      )}
    </Fold>
  );
}
