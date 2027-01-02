import { useEffect, useState } from "preact/hooks";
import type { StellaHook } from "../hooks/useStella.ts";
import type {
  FilesChange,
  ImagesChange,
  InputChange,
  PendingFile,
  PendingImage,
  StellaAgent,
  StellaAgentSummary,
  StellaStatus,
} from "../types.ts";
import { StellaSidebar } from "./StellaSidebar.tsx";
import { StellaView } from "./StellaView.tsx";

/**
 * stella mode's screen: the agents on the left, the open conversation in the
 * middle.
 *
 * Extracted from App.tsx, which held both modes' bodies in one JSX tree: a
 * change to stella's narrow-screen navigation (the two screens below the
 * compact width) meant reading code about tabs and a draft composer, and the
 * reverse. The split is by mode, which is the seam the product itself has —
 * the two modes share the shell (title bar, banners, dialogs) and nothing
 * about their body.
 *
 * stella has no tabs and no session list: the sidebar IS its list, and the
 * conversation is the whole surface. `data-screen` says which of the two the
 * reader is on, and the selection decides it — no extra state, so going back
 * and opening the same agent lands where the reader left off. With nobody
 * picked there is no conversation at all: the sheet is not drawn, and the list
 * stands in the middle of the window (stella.css). The same attribute narrows
 * the two to one screen each below the compact breakpoint (see
 * useCompactViewport); there it is the same answer, read by the stylesheet
 * inside its media query.
 */
export interface StellaModeScreenProps {
  /** Everything useStella answers (agents, selection, conversation, actions). */
  stella: StellaHook;
  /** The open agent's row, or null before the first selection. */
  agent: StellaAgentSummary | null;
  /** The machine's state, for the conversation header and the screen pane. */
  status: StellaStatus | null;
  /** The composer's unsent text and attachments, owned by the App so a
   * remount does not throw them away. */
  input: string;
  onInputChange: (change: InputChange) => void;
  images: PendingImage[];
  onImagesChange: (change: ImagesChange) => void;
  files: PendingFile[];
  onFilesChange: (files: FilesChange) => void;
  onAgentChanged: (agent: StellaAgent) => void;
  /** Open the create dialog. The App owns it (the title bar's create button
   * opens the same one at phone widths). */
  onNewAgent: () => void;
  /** Open an agent's conversation. A navigation: the address names the
   * conversation (`/agents/<id>`), which is what makes a conversation
   * reloadable and linkable. The way back to the list is the title bar's
   * (StellaTitleBarHeader.onBack), which the App draws. */
  onSelectAgent: (id: string) => void;
  onOpenSettings: () => void;
  /** Whether the reader wants the machine's screen open. Owned by the App
   * because the toggle that flips it lives in the title bar, which is drawn
   * above this screen (see App.tsx). */
  screenOpen: boolean;
  onScreenOpenChange: (open: boolean) => void;
  /** Whether the desktop agent sidebar is collapsed while reading a conversation. */
  sidebarCollapsed?: boolean;
  /** The title bar's search query, owned by the App. Non-empty means the
   * results panel is open above the conversation. */
  searchQuery?: string;
  /** Close the phone search bar after jumping to a hit. Absent while the
   * desktop search field stays in the title bar. */
  onSearchClose?: () => void;
}

export function StellaModeScreen({
  stella,
  agent,
  status,
  input,
  onInputChange,
  images,
  onImagesChange,
  files,
  onFilesChange,
  onAgentChanged,
  onNewAgent,
  onSelectAgent,
  onOpenSettings,
  screenOpen,
  onScreenOpenChange,
  sidebarCollapsed = false,
  searchQuery = "",
  onSearchClose,
}: StellaModeScreenProps) {
  const conversation = stella.conversation;
  const conversationOpen = stella.activeAgentId !== null;
  /* 会話シートの入場アニメ（stella.css の lum-enter-right）は `data-enter`
   * が立っている間だけ走る。属性をルールの条件にしないと、900px 境界
   * （狭い幅では animation:none）を跨ぐリサイズで animation が
   * none→値 に変わり、開くたびでなくリサイズのたびにシートが滑り込む。
   * レンダーの途中で open の変化を処理するのは usePresence と同じ理屈:
   * effect だと最初の1フレームが先に描かれて入場が遅れる。 */
  const [entering, setEntering] = useState(conversationOpen);
  const [seenOpen, setSeenOpen] = useState(conversationOpen);
  if (conversationOpen !== seenOpen) {
    setSeenOpen(conversationOpen);
    if (conversationOpen) setEntering(true);
  }
  useEffect(() => {
    if (!entering) return;
    // 正規の解放はシートからバブルしてくる animationend。こちらは
    // reduced-motion などイベントが来ない経路のための保険
    // （--lum-dur-slow 240ms より長めに取る）。
    const timer = setTimeout(() => setEntering(false), 700);
    return () => clearTimeout(timer);
  }, [entering]);
  return (
    <div
      className="stella-shell"
      data-screen={conversationOpen ? "conversation" : "list"}
      data-enter={entering || undefined}
      data-sidebar={sidebarCollapsed ? "collapsed" : undefined}
      onAnimationEnd={(event) => {
        // 入場が終わった時点でゲートの役目は終わり。他の子孫のアニメが
        // バブルしてくるため、名前でシートの入場だけに絞る。
        if (event.animationName === "lum-enter-right") setEntering(false);
      }}
    >
      <StellaSidebar
        agents={stella.agents}
        loading={stella.agentsLoading}
        activeId={stella.activeAgentId}
        onSelect={onSelectAgent}
        onChanged={stella.reloadAgents}
        onAgentChanged={onAgentChanged}
        onNewAgent={onNewAgent}
        onSetEnabled={stella.setAgentEnabled}
        onSetPrimary={stella.setAgentPrimary}
      />
      <StellaView
        agent={agent}
        conversation={conversation}
        sessionId={stella.sessionId}
        conversationError={stella.error}
        loading={stella.loading}
        status={status}
        screenOpen={screenOpen}
        onScreenOpenChange={onScreenOpenChange}
        searchQuery={searchQuery}
        onSearchClose={onSearchClose}
        input={input}
        onInputChange={onInputChange}
        images={images}
        onImagesChange={onImagesChange}
        files={files}
        onFilesChange={onFilesChange}
        onUploadFile={stella.uploadFile}
        onPrompt={(text, promptImages, promptFiles, replyTo) =>
          stella.prompt(text, promptImages, promptFiles, replyTo)
        }
        onAbort={() => stella.abort()}
        onAnswer={(toolCallId, answers) => stella.answer(toolCallId, answers)}
        onEnableAgent={(id) => stella.setAgentEnabled(id, true)}
        onRewind={(timestamp) => stella.rewind(timestamp)}
        onLoadOlder={stella.loadOlder}
        onLoadOlderUntil={stella.loadOlderUntil}
        loadingOlder={stella.loadingOlder}
        onFinishHandover={(note, toolCallId) =>
          stella.finishHandover(note, toolCallId)
        }
        onProvideEnv={(value, toolCallId) =>
          stella.provideEnv(value, toolCallId)
        }
        onDeclineEnv={(toolCallId) => stella.declineEnv(toolCallId)}
        onLendShare={(toolCallId) => stella.lendShare(toolCallId)}
        onDeclineShare={(toolCallId) => stella.declineShare(toolCallId)}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}
