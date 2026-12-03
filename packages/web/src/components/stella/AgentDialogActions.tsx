import { useT } from "../../i18n.ts";

/** The footer of a stella agent dialog: Cancel beside Save, the save's
 * label swapped for its in-flight one while the request runs. The edit and
 * the identity dialogs both end in this row, with the dialog's own
 * `canSave` deciding what the save may start (it already includes `busy`,
 * so a second press is impossible before it is a wrong one). The cancel's
 * arrow wrapper is the component's own: `onCancel` is often the modal's
 * close, whose optional parameter must never receive the click event. */
export function AgentDialogActions({
  busy,
  canSave,
  onCancel,
  onSave,
}: {
  busy: boolean;
  canSave: boolean;
  onCancel: () => void;
  onSave: () => Promise<void>;
}) {
  const t = useT();
  return (
    <div className="modal-actions">
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => onCancel()}
      >
        {t("common.cancel")}
      </button>
      <button
        type="button"
        className="btn primary"
        disabled={!canSave}
        onClick={() => void onSave()}
      >
        {busy ? t("common.saving") : t("common.save")}
      </button>
    </div>
  );
}
