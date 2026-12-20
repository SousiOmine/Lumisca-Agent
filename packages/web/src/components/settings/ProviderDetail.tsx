import { errorMessage, isLoopbackHost } from "@lumisca/core/shared";
import {
  IconCheck,
  IconCircleDashed,
  IconCopy,
  IconDownload,
  IconEdit,
  IconExternalLink,
  IconLoader2,
  IconLogin2,
  IconLogout,
  IconSend,
  IconTrash,
  IconUpload,
  IconX,
} from "@tabler/icons-preact";
// Since preact 11 the JSX namespace carries only the intrinsic elements;
// targeted event types live in the module root.
import type { TargetedEvent, TargetedKeyboardEvent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../../api.ts";
import { apiBase, withToken } from "../../api-client.ts";
import { confirmAction } from "../../confirm.ts";
import { useAsyncEffect } from "../../hooks/useAsync.ts";
import { useSavedNotice } from "../../hooks/useSave.ts";
import { useT } from "../../i18n.ts";
import { useProviderModels, useUserProviders } from "../../providers.ts";
import { openExternal, saveFile, saveFileSupported } from "../../shell.ts";
import type {
  ProviderAuthType,
  ProviderLoginEvent,
  ProviderLoginMethod,
  ProviderLoginPrompt,
  ProviderLoginSnapshot,
} from "../../types.ts";
import { SettingsSubHeader } from "./SettingsSubHeader.tsx";

/** One running login flow the settings UI is driving (started, then
 * polled until it settles). */
interface LoginFlow {
  sessionId: string;
  snapshot: ProviderLoginSnapshot | undefined;
}

const LOGIN_POLL_MS = 1200;

/** Settings → one provider: OAuth login for subscription providers,
 * API-key entry otherwise. `onBack` returns to the screen this was opened
 * from; `onDone` closes the dialog back to the provider list. */
export function ProviderDetail({
  providerId,
  onBack,
  onDone,
  onEditUser,
  onModelsToSelect,
}: {
  providerId: string;
  onBack: () => void;
  onDone: () => void;
  onEditUser?: (providerId: string) => void;
  /** Called when this provider becomes configured for the first time, so
   * the host can open the model selection screen. */
  onModelsToSelect?: (providerId: string) => void;
}) {
  const t = useT();
  const { providers, reload: reloadProviders } = useProviderModels("");
  const { ids: userProviderIds, reload: reloadUserProviders } =
    useUserProviders();
  const isUser = userProviderIds.has(providerId);
  const [removing, setRemoving] = useState(false);
  const [auth, setAuth] = useState<{
    configured: boolean;
    source?: string;
    authType?: ProviderAuthType;
    account?: string;
  }>({ configured: false });
  const [key, setKey] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const { saved: savedNotice, flash: flashSaved } = useSavedNotice();
  const [loginFlow, setLoginFlow] = useState<LoginFlow | undefined>();
  const [loginBusy, setLoginBusy] = useState(false);
  const [promptValue, setPromptValue] = useState("");
  const configuredBeforeLogin = useRef(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const credentialFile = useRef<HTMLInputElement | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const load = async () => {
    const authState = await api.providerAuth(providerId);
    setAuth(authState);
  };

  useAsyncEffect(
    (isStale) => {
      load().catch((e) => {
        if (!isStale()) setError(errorMessage(e));
      });
    },
    [providerId],
  );

  const provider = providers.find((p) => p.id === providerId);
  const authType = auth.authType ?? provider?.authType;
  const isOAuth = authType === "oauth";
  const loginMethods = provider?.loginMethods ?? [];
  const browserLogin = loginMethods.includes("browser");
  const deviceLogin = loginMethods.includes("device_code");
  const credentialTransfer = provider?.credentialTransfer === true;
  /** The page's own host is not the server's when the desktop shell shows a
   * remote server, so the API origin decides where the page really is. */
  const pageHost = (() => {
    const base = apiBase();
    if (base === "") return globalThis.location.hostname;
    try {
      return new URL(base).hostname;
    } catch {
      return "";
    }
  })();
  const localPage = isLoopbackHost(pageHost);
  const canBrowserLogin = browserLogin && localPage;

  /** Poll the running flow until it settles; on completion reload the
   * provider auth state (the server freshly resolved it). */
  useEffect(() => {
    if (!loginFlow) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const snapshot = await api.providerLoginPoll(
          providerId,
          loginFlow.sessionId,
        );
        if (cancelled) return;
        setLoginFlow((cur) => (cur ? { ...cur, snapshot } : cur));
        const terminal =
          snapshot.status !== "starting" && snapshot.status !== "waiting";
        if (!terminal) {
          pollTimer.current = setTimeout(poll, LOGIN_POLL_MS);
        }
      } catch (e) {
        if (!cancelled) {
          setError(errorMessage(e));
          setLoginFlow(undefined);
        }
      }
    };
    poll();
    return () => {
      cancelled = true;
      clearTimeout(pollTimer.current);
    };
    // The sessionId identifies the flow; new snapshots arrive through the
    // functional update below without restarting the polling loop.
  }, [loginFlow?.sessionId]);

  /** React to the flow reaching a terminal state. */
  useEffect(() => {
    const status = loginFlow?.snapshot?.status;
    if (!status || status === "starting" || status === "waiting") return;
    if (status === "done") {
      setNotice(t("settings.provider.loginDone"));
    } else if (status === "error") {
      setError(loginFlow.snapshot?.error ?? t("settings.provider.loginFailed"));
    }
    setLoginFlow(undefined);
    load().catch((e) => setError(errorMessage(e)));
    reloadProviders();
    if (status === "done" && !configuredBeforeLogin.current) {
      onModelsToSelect?.(providerId);
    }
  }, [loginFlow?.snapshot?.status]);

  const saveKey = async () => {
    if (!key.trim()) return;
    setSavingKey(true);
    setError(undefined);
    try {
      const before = await api.providerAuth(providerId);
      await api.setApiKey(providerId, key.trim());
      setKey("");
      flashSaved();
      await load();
      // A freshly stored key changes the provider's `configured` verdict:
      // the catalog store feeds the model picker and the composer's send
      // gate, so the change must reach it now (login/logout reload it for
      // the same reason).
      reloadProviders();
      if (!before.configured) onModelsToSelect?.(providerId);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSavingKey(false);
    }
  };

  const startLogin = async (method: ProviderLoginMethod) => {
    setLoginBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      configuredBeforeLogin.current = (
        await api.providerAuth(providerId)
      ).configured;
      const { sessionId } = await api.providerLogin(providerId, method);
      setLoginFlow({ sessionId, snapshot: undefined });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoginBusy(false);
    }
  };

  const cancelLogin = async () => {
    const flow = loginFlow;
    if (!flow) return;
    setLoginFlow(undefined);
    try {
      await api.providerLoginCancel(providerId, flow.sessionId);
      setNotice(t("settings.provider.loginCancelledNotice"));
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const respond = async (promptId: string, value: string) => {
    const flow = loginFlow;
    if (!flow) return;
    setError(undefined);
    try {
      await api.providerLoginRespond(
        providerId,
        flow.sessionId,
        promptId,
        value,
      );
      setPromptValue("");
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  /** Save the protected credential file. The desktop shell asks for a
   * destination and writes the server's bytes; a browser downloads it. */
  const exportCredential = async () => {
    setExporting(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const name = "lumisca-chatgpt-credential.json";
      if (saveFileSupported()) {
        const result = await saveFile(
          withToken(`/api/providers/${providerId}/credential`),
          name,
          { secret: true },
        );
        if (result.status === "saved") {
          setNotice(t("settings.provider.exportDone"));
        } else if (result.status !== "cancelled") {
          setError(result.detail ?? t("settings.provider.exportFailed"));
        }
        return;
      }
      const file = await api.providerCredentialExport(providerId);
      const blob = new Blob([JSON.stringify(file, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      URL.revokeObjectURL(url);
      setNotice(t("settings.provider.exportDone"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const importCredential = async (file: File) => {
    setImporting(true);
    setError(undefined);
    setNotice(undefined);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error(t("settings.provider.importInvalid"));
      }
      const before = await api.providerAuth(providerId);
      await api.providerCredentialImport(providerId, parsed);
      setNotice(t("settings.provider.importDone"));
      await load();
      reloadProviders();
      if (!before.configured) onModelsToSelect?.(providerId);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setImporting(false);
    }
  };

  const logout = async () => {
    setLoginBusy(true);
    setError(undefined);
    try {
      const result = await api.providerLogout(providerId);
      setNotice(t("settings.provider.logoutDone"));
      if (result.warning !== undefined) setError(result.warning);
      await load();
      reloadProviders();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoginBusy(false);
    }
  };

  /** Delete a user-defined provider and return to the list. */
  const removeProvider = async () => {
    if (
      !confirmAction(
        t("settings.provider.deleteConfirm", {
          name: provider?.name ?? providerId,
        }),
      )
    ) {
      return;
    }
    setRemoving(true);
    setError(undefined);
    try {
      await api.deleteUserProvider(providerId);
      reloadUserProviders();
      reloadProviders();
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setRemoving(false);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(t("settings.provider.copyDone"));
    } catch {
      setError(t("settings.provider.copyFailed"));
    }
  };

  const open = (url: string) => {
    openExternal(url).catch((e) => setError(errorMessage(e)));
  };

  const renderEvent = (event: ProviderLoginEvent, index: number) => {
    switch (event.type) {
      case "device_code":
        return (
          <div key={index} className="stack-6">
            <p className="settings-note">
              {t("settings.provider.deviceCodeLabel")}
            </p>
            <div className="login-code">{event.userCode}</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn small"
                onClick={() => copy(event.userCode)}
              >
                <IconCopy size={14} /> {t("settings.provider.copy")}
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => open(event.verificationUri)}
              >
                <IconExternalLink size={14} />{" "}
                {t("settings.provider.openLoginScreen")}
              </button>
            </div>
            <p className="settings-note">
              {t("settings.provider.deviceCodeHint")}
            </p>
          </div>
        );
      case "auth_url":
        return (
          <div key={index} className="stack-6">
            <button
              type="button"
              className="btn primary"
              onClick={() => open(event.url)}
            >
              <IconExternalLink size={14} />{" "}
              {t("settings.provider.loginInBrowser")}
            </button>
            {event.instructions && (
              <p className="settings-note">{event.instructions}</p>
            )}
          </div>
        );
      case "progress":
      case "info":
        return (
          <p key={index} className="settings-note">
            {event.message}
          </p>
        );
    }
  };

  const renderPrompt = (prompt: ProviderLoginPrompt & { id: string }) => {
    if (prompt.type === "select") {
      return (
        <div key={prompt.id} className="stack-6">
          <p className="settings-note">{prompt.message}</p>
          {prompt.options.map((option) => (
            <button
              type="button"
              key={option.id}
              className="btn"
              onClick={() => respond(prompt.id, option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      );
    }
    const submit = () => {
      if (promptValue.trim()) respond(prompt.id, promptValue.trim());
    };
    // A secret prompt is a password field, any other an ordinary text
    // field. The two elements share every attribute but `type`, which is
    // written as a literal in each branch: preact's JSX types make the
    // input attributes a union discriminated by `type` (its ARIA role
    // rules), and a `"text" | "password"` value cannot pick one member.
    // The flow's question names the field. A manual_code prompt shows its
    // message because it carries an instruction; text and secret prompts
    // keep the placeholder as their only caption.
    const field = {
      placeholder: prompt.placeholder,
      "aria-label": prompt.message,
      value: promptValue,
      onChange: (event: TargetedEvent<HTMLInputElement, Event>) =>
        setPromptValue(event.currentTarget.value),
      onKeyDown: (event: TargetedKeyboardEvent<HTMLInputElement>) => {
        // Enter while an IME is composing confirms the conversion, not the
        // prompt: submitting then would send half-typed text to the flow.
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") submit();
      },
      style: { flex: 1 },
    };
    return (
      <div key={prompt.id} className="stack-6">
        {prompt.type === "manual_code" && (
          <p className="settings-note">{prompt.message}</p>
        )}
        <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
          {prompt.type === "secret" ? (
            <input type="password" {...field} />
          ) : (
            <input type="text" {...field} />
          )}
          <button
            type="button"
            className="btn primary"
            onClick={submit}
            disabled={!promptValue.trim()}
          >
            <IconSend size={14} /> {t("settings.provider.send")}
          </button>
        </div>
      </div>
    );
  };

  const snapshot = loginFlow?.snapshot;
  const flowPrompt = snapshot?.prompt;
  const flowTerminal =
    snapshot !== undefined &&
    snapshot.status !== "starting" &&
    snapshot.status !== "waiting";

  return (
    <>
      <SettingsSubHeader onBack={onBack} title={provider?.name ?? providerId}>
        {auth.configured ? (
          <span className="provider-state configured">
            <IconCheck size={14} />{" "}
            {isOAuth
              ? t("settings.provider.loginStatus")
              : t("settings.provider.configured")}
          </span>
        ) : (
          <span className="provider-state">
            <IconCircleDashed size={14} />{" "}
            {t("settings.provider.notConfigured")}
          </span>
        )}
      </SettingsSubHeader>

      <div className="stack-8">
        {isOAuth ? (
          <div className="stack-8">
            <p className="settings-note">
              {t("settings.provider.oauthDescription")}
            </p>

            {auth.configured && auth.account !== undefined && (
              <p className="settings-note">
                {t("settings.provider.signedInAs", {
                  account: auth.account,
                })}
              </p>
            )}

            {auth.configured && (
              <button
                type="button"
                className="btn"
                onClick={logout}
                disabled={loginBusy}
              >
                <IconLogout size={14} /> {t("settings.provider.logout")}
              </button>
            )}

            {providerId === "openai-codex" && auth.configured && (
              <button
                type="button"
                className="btn small"
                onClick={() => open("https://chatgpt.com/settings/usage")}
              >
                <IconExternalLink size={14} />{" "}
                {t("settings.provider.manageChatGptUsage")}
              </button>
            )}

            {!loginFlow && (
              <div className="stack-8">
                {canBrowserLogin && (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => startLogin("browser")}
                    disabled={loginBusy}
                  >
                    {loginBusy ? (
                      <IconLoader2 size={14} className="spin" />
                    ) : (
                      <IconLogin2 size={14} />
                    )}
                    {t("settings.provider.loginWithBrowser")}
                  </button>
                )}
                {deviceLogin && (
                  <button
                    type="button"
                    className={canBrowserLogin ? "btn" : "btn primary"}
                    onClick={() => startLogin("device_code")}
                    disabled={loginBusy}
                  >
                    {loginBusy ? (
                      <IconLoader2 size={14} className="spin" />
                    ) : (
                      <IconLogin2 size={14} />
                    )}
                    {t("settings.provider.loginWithDeviceCode")}
                  </button>
                )}
                <p className="settings-note">
                  {localPage
                    ? t("settings.provider.loginHint")
                    : credentialTransfer
                      ? t("settings.provider.loginRemoteHint")
                      : t("settings.provider.loginServerMachineHint")}
                </p>
              </div>
            )}

            {isOAuth && credentialTransfer && (
              <div className="stack-8">
                {auth.configured && (
                  <button
                    type="button"
                    className="btn"
                    onClick={exportCredential}
                    disabled={exporting || importing}
                  >
                    {exporting ? (
                      <IconLoader2 size={14} className="spin" />
                    ) : (
                      <IconDownload size={14} />
                    )}
                    {t("settings.provider.exportCredential")}
                  </button>
                )}
                <input
                  ref={credentialFile}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: "none" }}
                  onChange={(event: TargetedEvent<HTMLInputElement, Event>) => {
                    const file = event.currentTarget.files?.[0];
                    if (file !== undefined) void importCredential(file);
                    event.currentTarget.value = "";
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => credentialFile.current?.click()}
                  disabled={exporting || importing}
                >
                  {importing ? (
                    <IconLoader2 size={14} className="spin" />
                  ) : (
                    <IconUpload size={14} />
                  )}
                  {t("settings.provider.importCredential")}
                </button>
                <p className="settings-note">
                  {t("settings.provider.credentialTransferHint")}
                </p>
              </div>
            )}

            {loginFlow && !flowTerminal && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <p
                  className="settings-note"
                  style={{ display: "flex", alignItems: "center", gap: 6 }}
                >
                  <IconLoader2 size={14} className="spin" />{" "}
                  {t("settings.provider.authWaiting")}
                </p>
                {(snapshot?.events ?? []).map(renderEvent)}
                {flowPrompt && renderPrompt(flowPrompt)}
                <button type="button" className="btn" onClick={cancelLogin}>
                  <IconX size={14} /> {t("common.cancel")}
                </button>
              </div>
            )}

            {snapshot?.status === "done" && (
              <p className="settings-note" style={{ color: "var(--ok)" }}>
                {t("settings.provider.loginDone")}
              </p>
            )}
            {snapshot?.status === "cancelled" && (
              <p className="settings-note">
                {t("settings.provider.loginCancelled")}
              </p>
            )}
            {snapshot?.status === "error" && (
              <div className="error-text">
                {snapshot.error ?? t("settings.provider.loginFailed")}
              </div>
            )}
          </div>
        ) : (
          <>
            <p className="settings-note">
              {t("settings.provider.apiKeyLabel")}
            </p>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="password"
                placeholder={
                  auth.configured
                    ? t("settings.provider.apiKeyPlaceholderOverwrite")
                    : t("settings.provider.apiKeyPlaceholderNew")
                }
                aria-label={t("settings.provider.apiKeyLabel")}
                value={key}
                onChange={(e) => setKey(e.currentTarget.value)}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn primary"
                onClick={saveKey}
                disabled={savingKey || !key.trim()}
              >
                {t("common.save")}
              </button>
            </div>
            {savedNotice && (
              <p
                className="settings-note"
                style={{ color: "var(--ok)" }}
                role="status"
              >
                {t("settings.provider.apiKeySaved")}
              </p>
            )}
          </>
        )}

        {/* A notice is the outcome of an action just taken (a copy, a login,
            a logout): a status line, so it is spoken when it appears. */}
        {notice && (
          <p
            className="settings-note"
            style={{ color: "var(--ok)" }}
            role="status"
          >
            {notice}
          </p>
        )}
        {error && <div className="error-text">{error}</div>}
      </div>

      <div className="modal-actions">
        {isUser && (
          <>
            {onEditUser && (
              <button
                type="button"
                className="btn"
                onClick={() => onEditUser(providerId)}
              >
                <IconEdit size={14} /> {t("common.edit")}
              </button>
            )}
            <button
              type="button"
              className="btn danger"
              onClick={removeProvider}
              disabled={removing}
            >
              <IconTrash size={14} /> {t("common.delete")}
            </button>
          </>
        )}
        <button type="button" className="btn primary" onClick={onDone}>
          {t("settings.provider.done")}
        </button>
      </div>
    </>
  );
}
