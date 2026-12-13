import type { SkillDef } from "../discover.ts";

/**
 * The built-in "acp-agents" skill: how to delegate work to an external
 * coding agent that speaks ACP (Agent Client Protocol).
 *
 * An ACP agent is a persistent worker inside this agent's machine: it has
 * its own model, its own tools, and a resumable session. It is delegated
 * to — not a sub-agent: it cannot see this conversation, your skills,
 * MEMORY.md or your tools, so the prompt must carry every fact it needs.
 *
 * The tools (acp_register, acp_list, acp_remove, acp_task, acp_status,
 * acp_send, acp_cancel — see acp/manager.ts and tools/acp.ts) are
 * discoverable rather than preloaded, and main-only, so this guide is the
 * only thing that tells the agent they exist — plus the parts a tool
 * description cannot say: registration has no approval step, tasks are
 * asynchronous, and what a session can continue across.
 *
 * Advertised only where the tools are (BuiltinContext.acp): a session
 * without them must not be pointed at a dead end.
 */

/** The SKILL.md body. English, like the tool descriptions it quotes. */
const SKILL_MD = `# ACP agents

An ACP agent is a coding agent installed inside this machine — a separate
program with its own model and its own tools, spoken to over the Agent
Client Protocol. Use one when the user wants a specific coding agent to do
the work, or when a task benefits from an agent that keeps a resumable
session of its own.

It is a delegate, not a sub-agent: it cannot see this conversation, your
skills, MEMORY.md, or your tools. Anything it needs — file paths, the
repo layout, what "it" refers to — must be written into the prompt. It
reads and writes this machine's files with its own tools; you do not
proxy its file or terminal access (the client advertises neither fs nor
terminal capabilities).

Seven tools manage it: acp_register, acp_list, acp_remove, acp_task,
acp_status, acp_send, acp_cancel. They are not preloaded, so find them
first:

1. tool_search with { "query": "acp", "limit": 10 } for the arguments.
2. tool_call with the tool name.

## Registering

acp_register checks that the command exists in the machine, then runs the
ACP handshake (initialize + session/new) before saving. No approval is
shown: registration is immediate and persistent, and acp_remove revokes
it.

Register a well-known agent like this:

- Devin:  { "name": "devin", "command": "devin",
            "args": ["acp", "--process-model", "in-process"] }
- OpenCode: { "name": "opencode", "command": "opencode", "args": ["acp"] }
- Pi:     { "name": "pi", "command": "acp-pi",
            "args": ["--workspace", "{cwd}"] }

"{cwd}" in args is replaced with the session's working directory. env
values are stored encrypted and only their names are listed back; put
credentials there, never in args. If the agent answers that a sign-in is
required, the registration is still saved — add the credential and try a
task. Any other failure saves nothing: fix the command and register
again.

## Running work

acp_task starts one prompt turn and returns immediately with a task id
(acp-N) and a session id (conv-*). The prompt runs in the background;
completion arrives as a "[Task ...]" notification. Do not poll in a loop:
wait for the notification, or use acp_status with wait=true when you must
block.

- acp_status reports a task by id, or the latest task of a session id:
  status, final text, recent tool activity, stop reason, error.
- acp_send sends a follow-up to an existing session. One prompt runs at
  a time: while a turn is live the message is queued and the reply says
  how many prompts are ahead.
- acp_cancel cancels the running turn and drops the queue.

## Sessions

A session continues: acp_send on the same conv-* id keeps the external
agent's context. After a process restart the agent may resume it
(session/resume) or reload it (session/load); an agent that can do
neither keeps the session only while its process lives — Pi is one
session per process and is not resumable after a restart. When a stored
session cannot be re-attached, a new one is started and the task result
says so.

## Permissions

A registration's permission decides how the agent's permission prompts
are answered:

- "allow" (default): grant, once.
- "ask": show the user a question card; 10 minutes without an answer is a
  deny.
- "deny": reject every request.
`;

/** Build the built-in acp-agents skill definition. Content is embedded
 * (no filesystem), so it survives bundling and any working directory. */
export function acpAgentsSkill(): SkillDef {
  return {
    name: "acp-agents",
    description:
      "Use this skill to delegate work to an external ACP coding agent " +
      "(Devin, OpenCode, Pi) installed inside this machine. It teaches " +
      "the acp_* tools, which are not preloaded: find them with " +
      "tool_search first. acp_task runs asynchronously and reports back " +
      "as a notification.",
    source: "builtin",
    read: (relativePath) => {
      if (relativePath !== undefined) {
        // One file per built-in skill: no follow-up files exist. The
        // message mirrors the file-based skills' read error.
        return Promise.reject(
          new Error(`No such file in skill "acp-agents": ${relativePath}`),
        );
      }
      return Promise.resolve(SKILL_MD);
    },
  };
}
