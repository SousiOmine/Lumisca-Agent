import {
  AcpAgentStore,
  type AcpAgentView,
  acpAgentView,
} from "../acp/agents.ts";
import type { SettingsRepo } from "../settings/repo.ts";

/** One stella agent's registered ACP agents. The registrations belong to
 * that agent alone, and the returned views carry only environment variable
 * names: acpAgentView has already reduced the secret values away. */
export class AcpService {
  constructor(private readonly settings: SettingsRepo) {}

  listAgents(agentId: string): AcpAgentView[] {
    return new AcpAgentStore(this.settings, agentId).list().map(acpAgentView);
  }
}
