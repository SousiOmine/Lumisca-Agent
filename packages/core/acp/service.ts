/**
 * The service the `/api/acp` routes drive: settings-backed CRUD over the
 * harness records, the probe that refreshes a harness's cached catalog,
 * and keeping the model registry in step so `acp:<id>` providers answer
 * every catalog question (and fail their runs cleanly) the moment a
 * harness exists.
 *
 * Provider registration happens here — not in CatalogStore's constructor —
 * because the store this reads is populated from the same settings the
 * service owns; the registry is rebuilt from the full list on every
 * mutation, which keeps add/edit/delete/probe under one sync rule.
 */

import { CoreError } from "../errors.ts";
import type { ModelManager } from "../models/mod.ts";
import type { SettingsRepo } from "../settings/repo.ts";
import type {
  AcpHarnessInput,
  AcpHarnessPatch,
  AcpHarnessView,
} from "../shared/acp.ts";
import { checkAcpAuth } from "./auth.ts";
import { probeAcpHarness } from "./probe.ts";
import { acpProviderOf } from "./provider.ts";
import {
  type AcpCatalogRecord,
  type AcpHarnessRecord,
  AcpHarnessStore,
  harnessViewOf,
} from "./store.ts";

export interface AcpServiceDeps {
  settings: SettingsRepo;
  models: ModelManager;
  /** The localized text a run against an `acp:` provider fails with (Stage
   * B replaces the provider's stub stream with real execution). */
  runError: () => string;
  /** Test seam: replace the real spawn+handshake. */
  probe?: typeof probeAcpHarness;
  /** Test seam: replace the real sign-in status command. */
  authCheck?: typeof checkAcpAuth;
}

export class AcpService {
  private readonly store: AcpHarnessStore;
  private readonly probeImpl: typeof probeAcpHarness;
  private readonly authCheckImpl: typeof checkAcpAuth;

  constructor(private readonly deps: AcpServiceDeps) {
    this.store = new AcpHarnessStore(deps.settings);
    this.probeImpl = deps.probe ?? probeAcpHarness;
    this.authCheckImpl = deps.authCheck ?? checkAcpAuth;
    this.syncProviders();
  }

  list(): AcpHarnessView[] {
    return this.store.list().map(harnessViewOf);
  }

  get(id: string): AcpHarnessView | undefined {
    const record = this.store.get(id);
    return record === undefined ? undefined : harnessViewOf(record);
  }

  /** The stored record itself — command, env (secrets) and catalog. For
   * the run path, which spawns the harness; never reaches the API (the
   * views above are what clients see). */
  record(id: string): AcpHarnessRecord | undefined {
    return this.store.get(id);
  }

  /** Persist a new harness and register its (empty) provider. The caller
   * decides when to probe — the route probes right after creating. */
  create(input: AcpHarnessInput): AcpHarnessView {
    const record = this.store.create(input);
    this.syncProviders();
    return harnessViewOf(record);
  }

  update(id: string, patch: AcpHarnessPatch): AcpHarnessView {
    const record = this.store.update(id, patch);
    if (record === undefined) {
      throw new CoreError(`ACP harness not found: ${id}`, "not_found");
    }
    this.syncProviders();
    return harnessViewOf(record);
  }

  remove(id: string): void {
    if (!this.store.remove(id)) {
      throw new CoreError(`ACP harness not found: ${id}`, "not_found");
    }
    this.syncProviders();
  }

  /** Re-run the handshake against the harness's command (on the server
   * host — Stage A probes only ever spawn there) and store the outcome on
   * the record. The view comes back either way: the status and error
   * fields carry the failure instead of an HTTP error, so the settings UI
   * shows the same state it will list next time. */
  async probe(id: string): Promise<AcpHarnessView> {
    const record = this.require(id);
    // The model handshake and the sign-in check are independent: a
    // signed-out agent may still fail the handshake, and a broken
    // handshake says nothing about sign-in.
    const [result, auth] = await Promise.all([
      this.probeImpl(
        { command: record.command, args: record.args, env: record.env },
        {},
      ),
      this.authCheckImpl(record),
    ]);
    if (result.ok) {
      this.store.saveCatalog(id, result.catalog);
    } else {
      this.store.saveProbeError(id, result.error);
    }
    this.store.saveAuth(id, auth);
    this.syncProviders();
    return harnessViewOf(this.require(id));
  }

  private require(id: string): AcpHarnessRecord {
    const record = this.store.get(id);
    if (record === undefined) {
      throw new CoreError(`ACP harness not found: ${id}`, "not_found");
    }
    return record;
  }

  /** Rebuild the whole set of `acp:` providers from the store: a
   * create/update/probe changes what the catalog offers, and a remove
   * retires the provider so sessions that already name it keep
   * resolving. */
  private syncProviders(): void {
    this.deps.models.syncAcpProviders(
      this.store
        .list()
        .map((record) => acpProviderOf(record, this.deps.runError)),
    );
  }
}

/** The catalog shape `probe` stores, re-exported for the tests that build
 * one. */
export type { AcpCatalogRecord };
