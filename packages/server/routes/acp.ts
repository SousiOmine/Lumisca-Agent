import type { AcpAgentView } from "@lumisca/core";
import { paths, routePath } from "@lumisca/core/shared";
import { Hono } from "hono";

/** The slice of the core these routes need (interface segregation). */
export interface AcpApi {
  listAgents(agentId: string): AcpAgentView[];
}

export function acpRoutes(core: AcpApi): Hono {
  const app = new Hono();

  // One agent's ACP agents, read by its conversation's information panel.
  // Read-only on purpose: the list belongs to the agent, and the agent's own
  // acp_register / acp_remove are the only things that change it.
  app.get(routePath(paths.stellaAgentAcp), (c) => {
    return c.json(core.listAgents(c.req.param("id")));
  });

  return app;
}
