/**
 * The protected file that moves a ChatGPT subscription credential between
 * Lumisca installations.
 *
 * Sign in with ChatGPT's self-hosted VM path completes OAuth where the
 * browser is, then transfers the credential to the machine that runs the
 * agent. The importing installation keeps its own host ID: the host ID in
 * this file is diagnostic only, so a laptop's ID cannot overwrite the
 * server's (see the self-hosted VM guidance).
 */

import { isRecord } from "../../fs.ts";
import { CHATGPT_PLAN_SCOPE, splitScopes } from "./oauth.ts";

/** Bump when a field changes shape; the importer refuses another version. */
export const CHATGPT_CREDENTIAL_FILE_VERSION = 1;

export interface ChatGptCredentialFile {
  version: 1;
  provider: "openai-codex";
  clientId: string;
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  expiresAt?: number;
  scopes: readonly string[];
  subject: string;
  email?: string;
  /** The exporting installation's host ID. The importer does not use it. */
  hostId?: string;
}

/** Build the file from a stored credential. An old credential without an
 * issued client ID cannot be transferred: its refresh token has no client
 * to renew it. */
export function chatGptCredentialFile(credential: {
  token: string;
  refreshToken?: string;
  clientId?: string;
  hostId?: string;
  idToken?: string;
  expiresAt?: number;
  scopes?: readonly string[];
  subject?: string;
  email?: string;
}): ChatGptCredentialFile {
  if (credential.clientId === undefined || credential.clientId.length === 0) {
    throw new Error(
      "このChatGPTのログインは古い方式です。設定からログアウトし、もう一度ログインしてください。",
    );
  }
  if (
    credential.refreshToken === undefined ||
    credential.refreshToken.length === 0
  ) {
    throw new Error(
      "ChatGPTの更新トークンがありません。もう一度ログインしてください。",
    );
  }
  if (credential.subject === undefined || credential.subject.length === 0) {
    throw new Error(
      "ChatGPTのアカウント情報がありません。もう一度ログインしてください。",
    );
  }
  return {
    version: CHATGPT_CREDENTIAL_FILE_VERSION,
    provider: "openai-codex",
    clientId: credential.clientId,
    accessToken: credential.token,
    refreshToken: credential.refreshToken,
    ...(credential.idToken !== undefined
      ? { idToken: credential.idToken }
      : {}),
    ...(credential.expiresAt !== undefined
      ? { expiresAt: credential.expiresAt }
      : {}),
    scopes: credential.scopes ?? [],
    subject: credential.subject,
    ...(credential.email !== undefined ? { email: credential.email } : {}),
    ...(credential.hostId !== undefined ? { hostId: credential.hostId } : {}),
  };
}

/** Validate a file another installation exported. The host ID is accepted
 * as metadata and deliberately not returned as the credential's identity. */
export function parseChatGptCredentialFile(
  value: unknown,
): ChatGptCredentialFile {
  if (!isRecord(value)) {
    throw new Error("認証情報ファイルの形式が正しくありません。");
  }
  if (value.version !== CHATGPT_CREDENTIAL_FILE_VERSION) {
    throw new Error("認証情報ファイルのバージョンに対応していません。");
  }
  if (value.provider !== "openai-codex") {
    throw new Error("この認証情報ファイルはChatGPTのものではありません。");
  }
  const clientId = nonEmpty(value.clientId, "clientId");
  if (clientId === "dynamic_agent_client") {
    throw new Error("認証情報ファイルのclient_idが発行済みではありません。");
  }
  const accessToken = nonEmpty(value.accessToken, "accessToken");
  const refreshToken = nonEmpty(value.refreshToken, "refreshToken");
  const subject = nonEmpty(value.subject, "subject");
  if (
    !Array.isArray(value.scopes) ||
    value.scopes.some((s) => typeof s !== "string")
  ) {
    throw new Error("認証情報ファイルのscopesが正しくありません。");
  }
  const scopes = splitScopes(value.scopes.join(" "));
  if (!scopes.includes(CHATGPT_PLAN_SCOPE)) {
    throw new Error("認証情報ファイルにChatGPTプランの利用権限がありません。");
  }
  const expiresAt = optionalNumber(value.expiresAt, "expiresAt");
  const idToken = optionalString(value.idToken, "idToken");
  const email = optionalString(value.email, "email");
  const hostId = optionalString(value.hostId, "hostId");
  return {
    version: CHATGPT_CREDENTIAL_FILE_VERSION,
    provider: "openai-codex",
    clientId,
    accessToken,
    refreshToken,
    scopes,
    subject,
    ...(idToken !== undefined ? { idToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(email !== undefined ? { email } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
  };
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`認証情報ファイルの${field}がありません。`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`認証情報ファイルの${field}が正しくありません。`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`認証情報ファイルの${field}が正しくありません。`);
  }
  return value;
}
