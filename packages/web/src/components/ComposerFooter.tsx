import {
  IconLoader2,
  IconMicrophone,
  IconPlayerStop,
} from "@tabler/icons-preact";
import type { ReactNode } from "preact/compat";
import { useRef, useState } from "preact/hooks";
import { useClickOutside } from "../hooks/useClickOutside.ts";
import { useExitAnimation } from "../hooks/useExitAnimation.ts";
import { usePopoverPlacement } from "../hooks/usePopoverPlacement.ts";
import { useT } from "../i18n.ts";
import { sendShortcutHint, useSendShortcut } from "../sendShortcut.ts";
import type { ModelInfo, ThinkingLevel } from "../types.ts";
import { type ComposerModel, ComposerModelBar } from "./ComposerModelBar.tsx";
import {
  ContextUsageCard,
  type ContextUsageData,
  ContextUsageTrigger,
} from "./ContextUsage.tsx";

/**
 * The row under the field: what the message will be sent with (the model, and
 * the meter for how full the context is) and the way to send it.
 *
 * It owns the two popovers that hang off that row and the rule between them
 * (opening one closes the other, and a click outside closes both). They were
 * state in Composer.tsx, where they had nothing to do with the text: the
 * measurement of the trigger and the portal into `document.body` belong to
 * the row the trigger sits on.
 *
 * The composer itself keeps no state about the footer, so a picker closed by
 * a click elsewhere closes here.
 */
export function ComposerFooter({
  modelBar,
  model,
  peerId,
  thinkingLevel,
  thinkingLevels,
  onModelSelect,
  onThinkingLevelChange,
  onOpenSettings,
  contextUsage,
  contextWarnRatio,
  onAbort,
  onSubmit,
  submitLabel,
  submitIcon: SubmitIcon,
  submitIconOnly,
  submitDisabled,
  voice,
}: {
  /** `"none"` draws no model line at all (a stella conversation). */
  modelBar: "picker" | "none";
  model: ComposerModel | null;
  peerId?: string;
  thinkingLevel?: ThinkingLevel;
  thinkingLevels?: ThinkingLevel[];
  onModelSelect: (provider: string, modelId: string, info?: ModelInfo) => void;
  onThinkingLevelChange?: (level: ThinkingLevel) => void;
  onOpenSettings?: () => void;
  /** Context usage for the meter + popover (undefined hides it: the session
   * has no assistant usage yet). */
  contextUsage?: ContextUsageData;
  /** Where the meter's bar turns amber (see shared/context-usage.ts). */
  contextWarnRatio?: number;
  onAbort?: () => void;
  onSubmit: () => void;
  submitLabel: string;
  /** Optional Tabler icon shown before the submit label. */
  submitIcon?: (props: { size?: string | number }) => ReactNode;
  /** Icon-only submit: the label becomes the accessible name and tooltip. */
  submitIconOnly?: boolean;
  submitDisabled?: boolean;
  /** Draw the voice-input control in place of the send button (an empty
   * field with speech-to-text configured). */
  voice?: VoiceAction;
}) {
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showCtx, setShowCtx] = useState(false);
  // The pickers close on outside click and Escape, like every other
  // dropdown (the refs wrap the trigger button + popover, so toggling the
  // trigger keeps working). The model popover is portaled to the body — the
  // chat pane clips its overflowing descendants, and the composer it hangs
  // over is the last thing inside that pane — so the portal is handed in as a
  // second "inside": a click on the popover is not a click outside.
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const modelPlacement = usePopoverPlacement(modelPickerRef, showModelPicker);
  const ctxRef = useRef<HTMLDivElement>(null);
  useClickOutside(
    modelPickerRef,
    () => setShowModelPicker(false),
    showModelPicker,
    { within: modelPopoverRef },
  );
  useClickOutside(ctxRef, () => setShowCtx(false), showCtx);
  // 閉じる判定は showCtx で即時に行い、DOM の除去だけを退出アニメの分だけ遅らせる。
  const ctxExit = useExitAnimation(showCtx);

  return (
    <div className="input-row">
      <ComposerModelBar
        mode={modelBar}
        model={model}
        peerId={peerId}
        thinkingLevel={thinkingLevel}
        thinkingLevels={thinkingLevels}
        onModelSelect={onModelSelect}
        onThinkingLevelChange={onThinkingLevelChange}
        onOpenSettings={onOpenSettings}
        open={showModelPicker}
        onOpenChange={(next) => {
          setShowModelPicker(next);
          if (next) setShowCtx(false);
        }}
        triggerRef={modelPickerRef}
        popoverRef={modelPopoverRef}
        placement={modelPlacement}
      />
      <div className="input-actions">
        {contextUsage !== undefined && (
          <div className="ctx-wrap" ref={ctxRef}>
            <ContextUsageTrigger
              summary={contextUsage.summary}
              contextWindow={contextUsage.contextWindow}
              warnRatio={contextWarnRatio}
              open={showCtx}
              onToggle={() => {
                setShowCtx((o) => !o);
                setShowModelPicker(false);
              }}
            />
            {ctxExit.mounted && (
              <ContextUsageCard
                summary={contextUsage.summary}
                contextWindow={contextUsage.contextWindow}
                warnRatio={contextWarnRatio}
                exiting={ctxExit.exiting}
                onAnimationEnd={ctxExit.onAnimationEnd}
              />
            )}
          </div>
        )}
        <ComposerActions
          onAbort={onAbort}
          onSubmit={onSubmit}
          submitLabel={submitLabel}
          submitIcon={SubmitIcon}
          submitIconOnly={submitIconOnly}
          submitDisabled={submitDisabled}
          voice={voice}
        />
      </div>
    </div>
  );
}

/** The voice-input control that replaces the send button while the field is
 * empty: idle offers the microphone, recording stops it, transcribing is a
 * disabled spinner. */
export interface VoiceAction {
  phase: "idle" | "recording" | "transcribing";
  onStart: () => void;
  onStop: () => void;
}

/** Stop and send, the two controls a message is sent with. They are their
 * own component because the compact composer puts them beside the field
 * instead of on the row under it, and the two places must keep the same
 * labels and the same target size. */
export function ComposerActions({
  onAbort,
  onSubmit,
  submitLabel,
  submitIcon: SubmitIcon,
  submitIconOnly,
  submitDisabled,
  voice,
}: {
  onAbort?: () => void;
  onSubmit: () => void;
  submitLabel: string;
  submitIcon?: (props: { size?: string | number }) => ReactNode;
  submitIconOnly?: boolean;
  submitDisabled?: boolean;
  voice?: VoiceAction;
}) {
  const t = useT();
  const sendShortcut = useSendShortcut();
  const submitTitle = `${submitLabel} (${sendShortcutHint(sendShortcut)})`;
  return (
    <>
      {onAbort && (
        <button
          type="button"
          className="btn danger"
          onClick={onAbort}
          aria-label={t("chat.composer.stop")}
          title={t("chat.composer.stop")}
        >
          <IconPlayerStop size={14} />
        </button>
      )}
      {voice === undefined ? (
        <button
          type="button"
          className={`btn primary${submitIconOnly ? "" : " btn-with-label"}`}
          onClick={onSubmit}
          disabled={submitDisabled}
          aria-label={submitIconOnly ? submitLabel : undefined}
          title={submitTitle}
        >
          {SubmitIcon && <SubmitIcon size={14} />}
          {!submitIconOnly && submitLabel}
        </button>
      ) : voice.phase === "transcribing" ? (
        <button
          type="button"
          className="btn primary"
          disabled
          aria-label={t("chat.composer.voice.transcribing")}
          title={t("chat.composer.voice.transcribing")}
        >
          <IconLoader2 size={16} className="spin" />
        </button>
      ) : voice.phase === "recording" ? (
        <button
          type="button"
          className="btn primary voice-recording"
          onClick={voice.onStop}
          aria-label={t("chat.composer.voice.stop")}
          title={t("chat.composer.voice.stop")}
        >
          <IconMicrophone size={16} />
        </button>
      ) : (
        <button
          type="button"
          className="btn primary"
          onClick={voice.onStart}
          aria-label={t("chat.composer.voice.start")}
          title={t("chat.composer.voice.start")}
        >
          <IconMicrophone size={16} />
        </button>
      )}
    </>
  );
}
