/**
 * The pieces a session's tool set is assembled FROM: the skill catalogue it
 * can see, the sandboxed file tools, the read-only investigation set, the
 * host backends and the two-backend pair a factory needs.
 *
 * These used to live in toolsets.ts, which also builds the three tool sets
 * (coding, stella, chat). The sub-agent hub needs the pieces (it builds its
 * own sets) and the factory needs the sets, so the two modules imported each
 * other: a pure builder could not be read without the hub in scope. Splitting
 * the pieces out leaves one direction — toolsets.ts imports the pieces, the
 * hub imports the pieces, and the pieces import neither.
 */
import type { Workspace } from "../domain/workspace.ts";
import { discoverPlugins } from "../plugins/discover.ts";
import type { CommandRunner } from "../ports/command-backend.ts";
import type { FileBackend } from "../ports/file-backend.ts";
import type { Tool } from "../ports/tool.ts";
import type { BashApprovalGate } from "../safety/bash-approval.ts";
import type { CommandSafety } from "../safety/command-safety.ts";
import { appSkillDirs as defaultAppSkillDirs } from "../settings/path.ts";
import { builtinSkills } from "../skills/builtin/mod.ts";
import { discoverSkills, type SkillDef } from "../skills/discover.ts";
import { Sandbox } from "../workspace/sandbox.ts";
import { createBashTool } from "./bash.ts";
import {
  createEditFileTool,
  createListDirTool,
  createReadFileTool,
  createWriteFileTool,
} from "./filesystem.ts";
import { HostCommandRunner } from "./host/command-runner.ts";
import { HostFileBackend } from "./host/files.ts";

/** Skills for a session, in precedence order: workspace `.agents/skills`,
 * then agent plugin skills (`skills/` of `.agents/plugins` plugins), then
 * the mode's shared folder (the Lumisca skills folder — see
 * `appSkillDirs`), then global `~/.agents/skills`, then app-embedded
 * built-in skills — any user skill shadows a same-named built-in one.
 * Shared with the sub-agent tool builders (tools/subagent-tools.ts) so both agent
 * kinds see the same skill set.
 *
 * `browserAvailable` gates the built-in web-browser skill: it is only
 * advertised when a browser backend is attached to the session, so a
 * session that can never run browser tools does not point the agent at
 * them. Undefined → the browser skill is not advertised (callers that
 * know the backend state must say so). `computerAvailable` gates the
 * built-in computer-use skill the same way: it is only advertised when the
 * machine can actually be driven AND the user enabled the feature.
 * `globalDirs` overrides the global skills directory (~/.agents/skills);
 * tests pass a fixture directory so they never read the developer's own
 * skills. `appSkillDirs` does the same for the shared folder.
 *
 * `skillAuthoring` advertises the built-in guide that teaches how to write
 * a skill with the file tools. Only a session that has those tools may see
 * it: a chat session has no `write`, and a guide pointing at a tool it does
 * not have is a dead end. */
export function sessionSkills(
  folders: string[],
  options: {
    browserAvailable?: boolean;
    computerAvailable?: boolean;
    /** Whether this session can start coding sub-agents (see the
     * coding-agents skill). */
    subagents?: boolean;
    /** Whether the session's main agent may change the app-level MCP
     * config (see the mcp-servers skill and mcp/manage-tools.ts). Omitted
     * for sub-agents, whose tool search cannot reach those tools. */
    mcpAdmin?: boolean;
    /** Whether the session's main agent may register and delegate to ACP
     * agents inside its machine (see the acp-agents skill and
     * acp/manager.ts). Main-only tools: omitted for sub-agents. */
    acp?: boolean;
    /** Whether the session may write skills with its file tools (see the
     * skill-authoring guide). Omitted for a session without them. */
    skillAuthoring?: boolean;
    globalDirs?: readonly string[];
    /** The shared skills folders of this mode; default resolved from the
     * environment (see `appSkillDirs`). */
    appSkillDirs?: readonly string[];
  } = {},
): SkillDef[] {
  const plugins = discoverPlugins(folders);
  const appDirs = options.appSkillDirs ?? defaultAppSkillDirs();
  return discoverSkills(folders, {
    pluginSkills: plugins.flatMap((p) => p.skills),
    appDirs,
    builtinSkills: builtinSkills({
      browser: options.browserAvailable === true,
      computer: options.computerAvailable === true,
      subagents: options.subagents === true,
      mcpAdmin: options.mcpAdmin === true,
      acp: options.acp === true,
      ...(options.skillAuthoring === true
        ? { skillAuthoring: { sharedDir: appDirs[0] } }
        : {}),
    }),
    globalDirs: options.globalDirs,
  });
}

/** The part of a session's skill catalog a sub-agent may load.
 *
 * A sub-agent is a worker, not the agent that owns the conversation: it
 * cannot reach main-only tools (`identity`, `agent_create`, the routines,
 * MCP administration), has no screen tools, and does not write skills. Every
 * built-in that teaches one of those would point at a tool the sub-agent
 * does not have, so only the built-ins whose context the sub-agent shares
 * survive. Skills from disk (its own, the machine's, the user's) pass
 * through untouched — the parent's catalog is the only one that can name
 * them, and the caller's getter keeps them current.
 *
 * `browserAvailable` / `computerAvailable` are the session's gates: a
 * sub-agent reaches the browser-lab and computer-use tools through the
 * session's tool registry, so their guides still apply. The coding-agents
 * guide is left out: it belongs to a stella conversation's main catalog,
 * and a sub-agent has no task hub of its own.
 */
export function subagentSkills(
  catalog: readonly SkillDef[],
  options: {
    browserAvailable?: boolean;
    computerAvailable?: boolean;
  },
): SkillDef[] {
  const allowed = new Set(
    builtinSkills({
      browser: options.browserAvailable === true,
      computer: options.computerAvailable === true,
      subagents: false,
    })
      .map((skill) => skill.name)
      // A sub-agent's text is a report to another model, not a screen, so
      // the app-card grammar is not part of its work.
      .filter((name) => name !== "app-ui"),
  );
  return catalog.filter(
    (skill) => skill.source !== "builtin" || allowed.has(skill.name),
  );
}

/** The sandboxed file tool set: read, write, edit, list_dir. The core of
 * every coding tool set (main agent and general sub-agents share it, so new
 * tools cannot drift between the two). Searching is the shell's job: bash
 * already has grep and find, and a second surface for the same directory
 * tree only makes the agent choose on every look. */
export function fileTools(files: FileBackend): Tool[] {
  return [
    createReadFileTool({ files }),
    createWriteFileTool({ files }),
    createEditFileTool({ files }),
    createListDirTool({ files }),
  ];
}

/** The read-only investigation tool set: read, list_dir, and a shell that
 * can search but not change anything (the prompt states the restriction;
 * the `explore` sub-agent is read-only by instruction, and bash is how it
 * greps and finds). */
export function readOnlyInvestigationTools(
  files: FileBackend,
  runner: CommandRunner,
  safety: CommandSafety | undefined,
  approval?: BashApprovalGate,
): Tool[] {
  return [
    createReadFileTool({ files }),
    createListDirTool({ files }),
    createBashTool({ files, runner, safety, approval }),
  ];
}

/** The tool backend of a workspace on this machine: files under the
 * workspace folders, commands on this host. The single place the host
 * implementations are chosen, so a caller that wants the stella VM's
 * backends has to say so explicitly.
 *
 * `appSkillDirs` adds the mode's shared skills folder as an extra sandbox
 * root (absolute path only): the agent writes the skills it wants every
 * agent to share there. Omitting it leaves the file tools confined to the
 * workspace, which is what a caller without one (a test, a job runner)
 * wants. */
export function hostBackends(
  workspace: Workspace,
  options: { appSkillDirs?: string[] } = {},
): {
  files: FileBackend;
  runner: CommandRunner;
} {
  return {
    files: new HostFileBackend(
      new Sandbox(workspace.folders, {
        extraRoots: options.appSkillDirs ?? defaultAppSkillDirs(),
      }),
    ),
    runner: new HostCommandRunner(),
  };
}

/** The two backends a tool set is built on. */
export interface ToolBackends {
  files: FileBackend;
  runner: CommandRunner;
}
