import { errorMessage } from "@lumisca/core/shared";
import {
  IconCircle,
  IconCircleDot,
  IconMessageQuestion,
  IconSend,
  IconSquare,
  IconSquareCheck,
  IconTerminal2,
} from "@tabler/icons-preact";
import { useState } from "preact/hooks";
import { useT } from "../i18n.ts";
import type { AskAnswer, AskQuestion, PendingQuestion } from "../types.ts";
import { Fold } from "./Panel.tsx";

/** Selected option indices per question id, inside one question card. */
type Selections = Record<string, number[]>;

/** Free-text input per question id, inside one question card. Always
 * available alongside the predefined options. */
type CustomInputs = Record<string, string>;

/** The user's answer for one question: the selected option labels and/or
 * the free-text input. Single choice is exclusive (free text wins);
 * multi choice combines selections with the free text. */
function toAnswer(
  question: AskQuestion,
  indices: number[],
  custom: string,
): AskAnswer {
  const trimmed = custom.trim();
  if (trimmed.length === 0) {
    return {
      id: question.id,
      values: indices.map((i) => question.options[i]!.label),
    };
  }
  if (question.multi === true) {
    return {
      id: question.id,
      values: [...indices.map((i) => question.options[i]!.label), trimmed],
    };
  }
  return { id: question.id, values: [trimmed] };
}

/** True when every question has at least one selection or a free-text
 * input (submit enabled). */
function allAnswered(
  questions: AskQuestion[],
  selections: Selections,
  customs: CustomInputs,
): boolean {
  return questions.every(
    (q) =>
      (selections[q.id]?.length ?? 0) > 0 ||
      (customs[q.id]?.trim().length ?? 0) > 0,
  );
}

/** Initial selection: the recommended option is preselected when given. */
function initialSelections(questions: AskQuestion[]): Selections {
  const selections: Selections = {};
  for (const q of questions) {
    if (q.recommended !== undefined && q.options[q.recommended] !== undefined) {
      selections[q.id] = [q.recommended];
    }
  }
  return selections;
}

function QuestionCard({
  pending,
  onAnswer,
}: {
  pending: PendingQuestion;
  onAnswer: (toolCallId: string, answers: AskAnswer[]) => Promise<void>;
}) {
  const t = useT();
  const [selections, setSelections] = useState<Selections>(() =>
    initialSelections(pending.questions),
  );
  const [customs, setCustoms] = useState<CustomInputs>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Toggle (multi) or replace (single) the selection of an option.
   * Single choice is exclusive with the free-text input: picking an
   * option clears it. */
  const select = (questionId: string, index: number, multi: boolean) => {
    setSelections((prev) => {
      const current = prev[questionId] ?? [];
      const next = multi
        ? current.includes(index)
          ? current.filter((i) => i !== index)
          : [...current, index]
        : [index];
      return { ...prev, [questionId]: next };
    });
    if (!multi) {
      setCustoms((prev) =>
        prev[questionId] ? { ...prev, [questionId]: "" } : prev,
      );
    }
  };

  /** Edit the free-text input. Single choice is exclusive: typing clears
   * the option selections so the answer stays a single value. */
  const editCustom = (questionId: string, value: string, multi: boolean) => {
    setCustoms((prev) => ({ ...prev, [questionId]: value }));
    if (!multi && value.trim().length > 0) {
      setSelections((prev) =>
        (prev[questionId]?.length ?? 0) > 0
          ? { ...prev, [questionId]: [] }
          : prev,
      );
    }
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await onAnswer(
        pending.toolCallId,
        pending.questions.map((q) =>
          toAnswer(q, selections[q.id] ?? [], customs[q.id] ?? ""),
        ),
      );
      // The panel disappears once the tool_end event arrives.
    } catch (e) {
      setError(errorMessage(e));
      setSubmitting(false);
    }
  };

  return (
    <div className="question-card">
      <div className="question-card-header">
        <IconMessageQuestion size={14} />
        <span>{t("panels.question.header")}</span>
      </div>
      {pending.questions.map((q) => {
        const multi = q.multi === true;
        const selected = selections[q.id] ?? [];
        const custom = customs[q.id] ?? "";
        return (
          <div key={q.id} className="question-item">
            {q.header && <div className="question-header">{q.header}</div>}
            <div className="question-text">{q.question}</div>
            <div
              className="question-options"
              role={multi ? "group" : "radiogroup"}
            >
              {q.options.map((option, index) => {
                const active = selected.includes(index);
                return (
                  <button
                    key={index}
                    type="button"
                    role={multi ? "checkbox" : "radio"}
                    aria-checked={active}
                    className={`question-option${active ? " selected" : ""}`}
                    onClick={() => select(q.id, index, multi)}
                  >
                    <span className="question-option-mark" aria-hidden="true">
                      {active ? (
                        multi ? (
                          <IconSquareCheck size={16} />
                        ) : (
                          <IconCircleDot size={16} />
                        )
                      ) : multi ? (
                        <IconSquare size={16} />
                      ) : (
                        <IconCircle size={16} />
                      )}
                    </span>
                    <span className="question-option-label">
                      {option.label}
                    </span>
                    {option.description && (
                      <span className="question-option-desc">
                        {option.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <input
              type="text"
              className="question-free-input"
              placeholder={t("panels.question.placeholder")}
              aria-label={t("panels.question.ariaLabel", {
                question: q.question,
              })}
              value={custom}
              onChange={(e) => editCustom(q.id, e.currentTarget.value, multi)}
            />
          </div>
        );
      })}
      <div className="question-card-footer">
        {error && <span className="question-error">{error}</span>}
        <button
          type="button"
          className="btn primary"
          onClick={submit}
          disabled={
            submitting || !allAnswered(pending.questions, selections, customs)
          }
        >
          <IconSend size={14} />
          {submitting
            ? t("panels.question.submitting")
            : t("panels.question.submit")}
        </button>
      </div>
    </div>
  );
}

/** A command approval request (the bash approval gate): the command and the
 * rule that asked for it, with Allow and Deny. The answer values are the
 * stable "allow" / "deny", never the label the button shows. */
function ApprovalCard({
  toolCallId,
  questionId,
  approval,
  onAnswer,
}: {
  toolCallId: string;
  questionId: string;
  approval: NonNullable<AskQuestion["approval"]>;
  onAnswer: (toolCallId: string, answers: AskAnswer[]) => Promise<void>;
}) {
  const t = useT();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (allow: boolean) => {
    setSubmitting(true);
    setError(null);
    try {
      await onAnswer(toolCallId, [
        { id: questionId, values: [allow ? "allow" : "deny"] },
      ]);
      // The card disappears once question_end arrives.
    } catch (e) {
      setError(errorMessage(e));
      setSubmitting(false);
    }
  };

  return (
    <div className="question-card bash-approval-card">
      <div className="question-card-header">
        <IconTerminal2 size={14} />
        <span>{t("panels.approval.header")}</span>
      </div>
      <pre className="bash-approval-command">{approval.command}</pre>
      <div className="bash-approval-rule">
        {t("panels.approval.rule", { rule: approval.because })}
      </div>
      <div className="bash-approval-cwd">{approval.cwd}</div>
      <div className="question-card-footer">
        {error && <span className="question-error">{error}</span>}
        <button
          type="button"
          className="btn"
          disabled={submitting}
          onClick={() => void decide(false)}
        >
          {t("panels.approval.deny")}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={submitting}
          onClick={() => void decide(true)}
        >
          {t("panels.approval.allow")}
        </button>
      </div>
    </div>
  );
}

/** The agent's pending questions (ask tool), shown above the composer.
 * One card per tool call; each card submits its answers independently. */
export function QuestionPanel({
  pending,
  onAnswer,
}: {
  pending: PendingQuestion[];
  onAnswer: (toolCallId: string, answers: AskAnswer[]) => Promise<void>;
}) {
  // 回答で消える判定は即時に行い、DOM の除去だけは Fold が高さを畳むまで
  // 遅らせる（消えた瞬間にコンポーザが跳ばないように）。
  const open = pending.length > 0;
  return (
    <Fold open={open}>
      {open && (
        <div className="question-panel">
          {pending.map((p) => {
            const question =
              p.questions.length === 1 ? p.questions[0] : undefined;
            if (question?.approval !== undefined) {
              return (
                <ApprovalCard
                  key={p.toolCallId}
                  toolCallId={p.toolCallId}
                  questionId={question.id}
                  approval={question.approval}
                  onAnswer={onAnswer}
                />
              );
            }
            return (
              <QuestionCard
                key={p.toolCallId}
                pending={p}
                onAnswer={onAnswer}
              />
            );
          })}
        </div>
      )}
    </Fold>
  );
}
