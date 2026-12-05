import {
  IconAlertTriangle,
  IconCheck,
  IconClipboard,
} from "@tabler/icons-preact";
import { useState } from "preact/hooks";
import { useSavedNotice } from "../hooks/useSave.ts";
import type { ServerHealth } from "../hooks/useServerHealth.ts";
import { useT } from "../i18n.ts";
import { Fold } from "./Panel.tsx";

/** Banner shown when the desktop local server looks unreachable: recent
 * fetch/WS failures plus the shell confirming the child is gone — or
 * failures persisting while the child is alive (a hang). Offers one-click
 * restart (through the shell) and the captured server log tail for
 * copy-paste diagnosis ("勝手に落ちる" reports).
 */
export function ServerDownBanner({ health }: { health: ServerHealth }) {
  const t = useT();
  const [showLog, setShowLog] = useState(false);
  const { saved: copied, flash: flashCopied } = useSavedNotice(1500);
  const { server } = health;

  const crashed = server?.liveness === "exited";
  const hung = server?.liveness === "running";
  const headline = crashed
    ? server?.exitCode != null
      ? t("chrome.serverDown.crashed", { code: String(server.exitCode) })
      : t("chrome.serverDown.crashedNoCode")
    : hung
      ? t("chrome.serverDown.hung")
      : t("chrome.serverDown.unreachable");
  const logTail = server?.logTail?.trim() ?? "";

  const copyLog = async () => {
    const body = [
      headline,
      server?.port != null ? `port: ${server.port}` : "",
      server?.exitCode != null ? `exit code: ${server.exitCode}` : "",
      "",
      logTail || t("chrome.serverDown.noLog"),
    ]
      .filter((line, i) => i < 3 || line !== "")
      .join("\n");
    try {
      await navigator.clipboard.writeText(body);
      flashCopied();
    } catch {
      // Clipboard unavailable: the <pre> below stays selectable.
    }
  };

  // 消えるときは高さごと畳む: 復帰で瞬時に unmount すると下の会話が
  // バナーの高さ分跳ぶ（UpdateBanner と同じ理由）。
  return (
    <Fold open={health.disconnected}>
      <div className="server-down-banner" role="alert">
        <IconAlertTriangle size={16} className="server-down-icon" />
        <div className="server-down-body">
          <span className="server-down-text">
            {headline}
            {". "}
            {t("chrome.serverDown.note")}
          </span>
          {health.restartError && (
            <span className="error-text server-down-error">
              {t("chrome.serverDown.restartFailed", {
                error: health.restartError,
              })}
            </span>
          )}
          {showLog && (
            <pre className="server-down-log">
              {logTail || t("chrome.serverDown.noLog")}
            </pre>
          )}
        </div>
        <div className="server-down-actions">
          <button
            type="button"
            className="btn primary small"
            disabled={health.restarting}
            onClick={() => void health.restart()}
          >
            {health.restarting
              ? t("chrome.serverDown.restarting")
              : t("chrome.serverDown.restart")}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => setShowLog((v) => !v)}
            aria-expanded={showLog}
          >
            {showLog
              ? t("chrome.serverDown.hideLog")
              : t("chrome.serverDown.showLog")}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => void copyLog()}
            title={t("chrome.serverDown.copyLogTitle")}
          >
            {copied ? <IconCheck size={14} /> : <IconClipboard size={14} />}
            {t("chrome.serverDown.copyLog")}
          </button>
          {/* Mounted empty and filled on success: a live region has to be in
            the tree before its text changes to be announced. */}
          <span className="visually-hidden" role="status">
            {copied ? t("chrome.serverDown.copied") : null}
          </span>
          <button
            type="button"
            className="btn small"
            onClick={health.dismiss}
            title={t("common.close")}
            aria-label={t("common.close")}
          >
            {t("common.close")}
          </button>
        </div>
      </div>
    </Fold>
  );
}
