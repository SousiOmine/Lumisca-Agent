/**
 * Everything a stella session's tools need, resolved once per agent open.
 *
 * The factory asks the pool for this and either gets it (a stella session) or
 * does not (every other session, which uses the host). Bundling it keeps the
 * factory from growing four separate seams — backends, spawner, skills,
 * screen — that must all be supplied together for a stella session to work at
 * all.
 */

import type { BackgroundSpawner } from "../ports/background-backend.ts";
import type { CommandRunner } from "../ports/command-backend.ts";
import type { FileBackend } from "../ports/file-backend.ts";
import type { Tool } from "../ports/tool.ts";
import type { SkillDef } from "../skills/discover.ts";
import type { VmChannelOpener, VmExec } from "./container.ts";
import type { EnvRequestHub } from "./env-request.ts";
import type { HandoverHub } from "./handover.ts";

export interface StellaRuntime {
  /** The session's working folder inside the machine: where relative paths
   * resolve and where bash starts. One folder per agent, so two agents do
   * not share their `src/`. */
  cwd: string;
  files: FileBackend;
  runner: CommandRunner;
  /** One-shot exec on the machine's seam (the scripting tool call writes its
   * program file through it). */
  exec: VmExec;
  /** Opens an interactive exec: how the scripting tool call keeps a
   * program's tool calls connected to the server (see
   * code-execution/vm.ts). */
  channel: VmChannelOpener;
  backgroundSpawner: BackgroundSpawner;
  /** The session's skill catalog: the machine's `.agents/skills` plus the
   * user's host-global and built-in skills. Read synchronously because the
   * agent factory builds tools synchronously (a rebuild happens mid-change);
   * `refreshSkills` re-reads it, and every caller that opens a session awaits
   * that first. A catalog a few seconds stale is harmless for the published
   * listing — it is a list of names and descriptions — and the skill tool
   * re-reads on a name the cache does not know, so a skill installed since
   * the last read is loadable immediately (see skills/tool.ts). */
  skills(): SkillDef[];
  /** Re-read the catalog from the machine (awaited before a session opens). */
  refreshSkills(): Promise<void>;
  /** The screen tools (`vm_screenshot` / `vm_act` / `vm_ask_user`),
   * preloaded. */
  screenTools: Tool[];
  /** The semantic tools (`vm_find` / `vm_do` / `vm_wait`), preloaded
   * alongside the screen tools: they address the machine's widgets by role
   * and name through the accessibility tree, which is cheaper and more
   * precise than reading coordinates off a picture. */
  semanticTools: Tool[];
  /** The routine tools (`routine_create` / `list` / `update` / `delete` /
   * `run`), bound to this session's agent. Discoverable through
   * tool_search, not preloaded. */
  routineTools: Tool[];
  /** The session's screen hand-over: the tool blocks inside it while the
   * user drives the machine, and the agent tears it down with the run. */
  handoverHub: HandoverHub;
  /** `vm_env`, discoverable through tool_search: it asks the user for a
   * secret and stores it in the machine. Main-only and not preloaded, so the
   * built-in `vm-env` skill is what tells the agent it exists. */
  envTool: Tool;
  /** The session's environment-variable request: `vm_env` blocks inside it
   * while the dialog is up, and the agent tears it down with the run. */
  envRequestHub: EnvRequestHub;
  /** `agent_create`, which adds another agent to the sidebar. */
  agentTool: Tool;
  /** `history_search`, which reads this conversation's saved history back
   * (the turns a compaction checkpoint replaced are no longer in the
   * model's context, but every message is still a row). */
  historyTool: Tool;
  /** `identity`, which reads and rewrites the agent's own description of
   * itself (the persona the agent writes, separate from the role the user
   * gave it at creation). */
  identityTool: Tool;
  /** The memory tools (`memory_search` / `get` / `add` / `update` /
   * `forget`): the agent's notes across conversations, in the app's
   * database. Preloaded for the main agent, not handed to sub-agents. */
  memoryTools: Tool[];
}
