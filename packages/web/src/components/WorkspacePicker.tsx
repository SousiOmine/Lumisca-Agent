import {
  IconChevronDown,
  IconFolder,
  IconMessage,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-preact";
import { useRef, useState } from "preact/hooks";
import { useClickOutside } from "../hooks/useClickOutside.ts";
import { useExitAnimation } from "../hooks/useExitAnimation.ts";
import { useT } from "../i18n.ts";
import type { Workspace } from "../types.ts";

interface WorkspacePickerProps {
  workspaces: Workspace[];
  /** The folder-less chat workspace ("simple chat" without a workspace),
   * pinned as the first option. */
  chat?: Workspace;
  /** Currently selected workspace id ("" when none). */
  value: string;
  onChange: (id: string) => void;
  onEdit: (workspace: Workspace) => void;
  onDelete: (workspace: Workspace) => void;
  /** Called when the user wants to create a new workspace. */
  onCreate: () => void;
}

/** Custom workspace dropdown with per-item edit/delete actions, listing the
 * workspaces of the server this window displays. */
export function WorkspacePicker({
  workspaces,
  chat,
  value,
  onChange,
  onEdit,
  onDelete,
  onCreate,
}: WorkspacePickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const selectable = [...(chat ? [chat] : []), ...workspaces];
  const selected = selectable.find((w) => w.id === value);

  useClickOutside(rootRef, () => setOpen(false), open);
  // 閉じる判定は open で即時に行い、DOM の除去だけを退出アニメの分だけ遅らせる。
  const exit = useExitAnimation(open);

  return (
    <div className="workspace-picker" ref={rootRef}>
      <button
        type="button"
        className="workspace-picker-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={selected ? selected.name : t("chrome.workspacePicker.select")}
      >
        <span className="workspace-picker-name">
          {selected ? selected.name : t("chrome.workspacePicker.none")}
        </span>
        <span className={`workspace-picker-chevron${open ? " open" : ""}`}>
          <IconChevronDown size={16} />
        </span>
      </button>

      {exit.mounted && (
        <div
          className="workspace-popover"
          role="listbox"
          data-exit={exit.exiting || undefined}
          onAnimationEnd={exit.onAnimationEnd}
        >
          {selectable.length === 0 && (
            <div className="workspace-popover-empty">
              {t("chrome.workspacePicker.none")}
            </div>
          )}
          {chat && (
            <div
              role="option"
              aria-selected={chat.id === value}
              className={`workspace-option chat-workspace${
                chat.id === value ? " selected" : ""
              }`}
              onClick={() => {
                onChange(chat.id);
                setOpen(false);
              }}
            >
              <span className="workspace-option-icon">
                <IconMessage size={14} />
              </span>
              <span className="workspace-option-name">
                {t("chrome.workspacePicker.chatOnly")}
              </span>
            </div>
          )}
          {workspaces.map((ws) => (
            <div
              key={ws.id}
              role="option"
              aria-selected={ws.id === value}
              className={`workspace-option${
                ws.id === value ? " selected" : ""
              }`}
              onClick={() => {
                onChange(ws.id);
                setOpen(false);
              }}
            >
              <span className="workspace-option-icon">
                <IconFolder size={14} />
              </span>
              <span className="workspace-option-name" title={ws.name}>
                {ws.name}
              </span>
              <span className="workspace-option-meta">
                {t("chrome.workspacePicker.folderCount", {
                  count: ws.folders.length,
                })}
              </span>
              <span className="workspace-option-actions">
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.edit")}
                  aria-label={t("chrome.workspacePicker.editNamed", {
                    name: ws.name,
                  })}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    onEdit(ws);
                  }}
                >
                  <IconPencil size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.delete")}
                  aria-label={t("chrome.workspacePicker.deleteNamed", {
                    name: ws.name,
                  })}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    onDelete(ws);
                  }}
                >
                  <IconTrash size={14} />
                </button>
              </span>
            </div>
          ))}
          <button
            type="button"
            className="workspace-option create"
            onClick={() => {
              setOpen(false);
              onCreate();
            }}
          >
            <IconPlus size={14} />
            <span>{t("chrome.workspacePicker.create")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
