/**
 * The `/api/acp/harnesses` surface: the ACP harnesses the settings UI
 * manages (see core/acp). Env var VALUES never leave the server — the
 * stored record is encrypted and the view carries key names only.
 */

import {
  type AcpHarnessInput,
  type AcpHarnessPatch,
  type AcpHarnessView,
  type AcpPlacement,
  paths,
  routePath,
} from "@lumisca/core/shared";
import { Hono } from "hono";
import {
  AppError,
  parseBody,
  requireBody,
  requireNonEmptyString,
  requireStringArray,
} from "./util.ts";

/** The slice of the core these routes need (interface segregation). */
export interface AcpApi {
  list(): AcpHarnessView[];
  create(input: AcpHarnessInput): AcpHarnessView;
  update(id: string, patch: AcpHarnessPatch): AcpHarnessView;
  remove(id: string): void;
  /** Spawn + handshake the harness, store the outcome, return the view
   * (status/error carry a failed probe — the route itself stays 200). */
  probe(id: string): Promise<AcpHarnessView>;
}

/** A `Record<string, string>` body field: present entries must have
 * non-empty keys and string values (env vars and configDefaults both). */
function optionalStringRecord(
  value: unknown,
  what: string,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AppError(`${what} must be an object`, 400);
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key.trim() === "" || typeof entry !== "string") {
      throw new AppError(
        `${what} entries must map a non-empty name to a string`,
        400,
      );
    }
  }
  return value as Record<string, string>;
}

function optionalPlacement(value: unknown): AcpPlacement | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== "agent" && value !== "server") {
    throw new AppError('placement must be "agent" or "server"', 400);
  }
  return value;
}

export function acpRoutes(core: AcpApi): Hono {
  const app = new Hono();

  app.get(routePath(paths.acpHarnesses), (c) => {
    return c.json({ harnesses: core.list() });
  });

  /** Create, then probe: the response's `status`/`error`/`models` are the
   * probe result the form shows inline. */
  app.post(routePath(paths.acpHarnesses), async (c) => {
    const body = requireBody(await parseBody<Record<string, unknown>>(c));
    const env = optionalStringRecord(body.env, "env");
    const placement = optionalPlacement(body.placement);
    const created = core.create({
      name: requireNonEmptyString(body.name, "name"),
      command: requireNonEmptyString(body.command, "command"),
      ...(body.args !== undefined
        ? { args: requireStringArray(body.args, "args") }
        : {}),
      ...(env !== undefined ? { env } : {}),
      ...(placement !== undefined ? { placement } : {}),
      ...(body.authStatus !== undefined
        ? { authStatus: requireStringArray(body.authStatus, "authStatus") }
        : {}),
    });
    const harness = await core.probe(created.id);
    return c.json({ harness });
  });

  app.put(routePath(paths.acpHarness), async (c) => {
    const body = requireBody(await parseBody<Record<string, unknown>>(c));
    const env = optionalStringRecord(body.env, "env");
    const placement = optionalPlacement(body.placement);
    const configDefaults = optionalStringRecord(
      body.configDefaults,
      "configDefaults",
    );
    const patch: AcpHarnessPatch = {
      ...(body.name !== undefined
        ? { name: requireNonEmptyString(body.name, "name") }
        : {}),
      ...(body.command !== undefined
        ? { command: requireNonEmptyString(body.command, "command") }
        : {}),
      ...(body.args !== undefined
        ? { args: requireStringArray(body.args, "args") }
        : {}),
      ...(env !== undefined ? { env } : {}),
      ...(placement !== undefined ? { placement } : {}),
      ...(configDefaults !== undefined ? { configDefaults } : {}),
      ...(body.authStatus !== undefined
        ? { authStatus: requireStringArray(body.authStatus, "authStatus") }
        : {}),
    };
    return c.json({ harness: core.update(c.req.param("id"), patch) });
  });

  app.delete(routePath(paths.acpHarness), (c) => {
    core.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post(routePath(paths.acpHarnessProbe), async (c) => {
    return c.json({ harness: await core.probe(c.req.param("id")) });
  });

  return app;
}
