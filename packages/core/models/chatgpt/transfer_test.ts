import { test } from "bun:test";
import { assertEquals, assertThrows } from "@std/assert";
import { CHATGPT_SCOPES } from "./oauth.ts";
import {
  CHATGPT_CREDENTIAL_FILE_VERSION,
  chatGptCredentialFile,
  parseChatGptCredentialFile,
} from "./transfer.ts";

const stored = {
  type: "oauth" as const,
  token: "access-1",
  refreshToken: "refresh-1",
  expiresAt: 12345,
  clientId: "oaiapp_test",
  hostId: "urn:uuid:laptop",
  idToken: "id-token",
  subject: "subject-1",
  email: "user@example.com",
  scopes: CHATGPT_SCOPES,
};

test("a stored credential exports every field the importer needs", () => {
  const file = chatGptCredentialFile(stored);
  assertEquals(file.version, CHATGPT_CREDENTIAL_FILE_VERSION);
  assertEquals(file.provider, "openai-codex");
  assertEquals(file.clientId, "oaiapp_test");
  assertEquals(file.accessToken, "access-1");
  assertEquals(file.refreshToken, "refresh-1");
  assertEquals(file.expiresAt, 12345);
  assertEquals(file.subject, "subject-1");
  assertEquals(file.email, "user@example.com");
  assertEquals(file.scopes, CHATGPT_SCOPES);
  // The source host ID travels for diagnostics; the importer replaces it.
  assertEquals(file.hostId, "urn:uuid:laptop");
});

test("an old credential without an issued client id is not transferable", () => {
  assertThrows(
    () => chatGptCredentialFile({ ...stored, clientId: undefined }),
    Error,
    "古い方式",
  );
  assertThrows(
    () => chatGptCredentialFile({ ...stored, refreshToken: undefined }),
    Error,
    "更新トークン",
  );
});

test("the importer accepts the exported shape", () => {
  const file = chatGptCredentialFile(stored);
  assertEquals(parseChatGptCredentialFile(file), file);
});

test("the importer refuses another version, provider or plan scope", () => {
  const file = chatGptCredentialFile(stored);
  assertThrows(
    () => parseChatGptCredentialFile({ ...file, version: 2 }),
    Error,
    "バージョン",
  );
  assertThrows(
    () => parseChatGptCredentialFile({ ...file, provider: "openai" }),
    Error,
    "ChatGPTのものではありません",
  );
  assertThrows(
    () => parseChatGptCredentialFile({ ...file, scopes: ["openid"] }),
    Error,
    "ChatGPTプラン",
  );
  assertThrows(
    () => parseChatGptCredentialFile({ ...file, clientId: "" }),
    Error,
    "clientId",
  );
  assertThrows(
    () => parseChatGptCredentialFile({ ...file, expiresAt: "soon" }),
    Error,
    "expiresAt",
  );
});
