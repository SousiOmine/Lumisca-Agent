import type { SkillDef } from "../discover.ts";

/**
 * The built-in "memory" skill: the agent's notes across conversations, kept
 * in the app's database and indexed in MEMORY.md.
 *
 * The memory tools are discoverable rather than preloaded (they are main-only,
 * like identity): this guide is what tells the agent they exist. The tools'
 * own descriptions carry their contracts; what this skill adds is when a
 * memory is worth saving, what does not belong in one, and how the automatic
 * forgetting works.
 */

const SKILL_MD = `# Your memory

Your folder's MEMORY.md is an index of the memories you keep for later runs:
one line per memory, an id like [#12] and a one-line description. The
memories themselves live in the app's memory store. Do not edit MEMORY.md
by hand — the memory tools rewrite it from the store, and a conversation
open refreshes it.

The tools are not preloaded. Find them with tool_search (query "memory")
and call them with tool_call:

- memory_search with a query searches descriptions and text. Omit the query
  to list every active memory (the same index as MEMORY.md).
- memory_get reads one memory by id and counts as a use.
- memory_add saves a new memory: a one-line description and the text.
- memory_update corrects one: a content change supersedes the old row and
  gives the new one a new id; changing only pinned keeps the id.
- memory_forget removes one: its text is cleared and it leaves the index.

## What to save

Search your memories before work that may depend on an earlier run — the
user's preferences, where you put something, how a project is set up.

Save, without being asked, a fact that will still be true in the next
conversation: how this user wants things done, what you set up and where,
the conventions of their project, a trap you already hit. Do not save the
diary of one task, instructions for one request, or anything you can read
from the files.

Never save secrets: passwords, tokens, API keys, private URLs.

## Kinds and protection

- fact (default): a standing fact.
- procedure: how to do something; stays useful longest.
- dated: a fact tied to a specific date, such as a deadline or an event
  on a day; fades fastest.
- note: anything else.

Use source "user" when the user stated the fact themselves. Such memories
are never forgotten automatically. Set pinned only when a memory must never
fade on its own.

## Forgetting

Memories nobody reads fade: after enough idle time a memory whose
recency-weighted use count is low becomes dormant (it leaves the index and
search), and later its text is cleared while the row keeps its id. Reading
a memory with memory_get counts as a use and revives a dormant one. Notes
imported from an older hand-written MEMORY.md are never forgotten
automatically. If a memory is wrong, update it; if it should go, forget
it.
`;

/** Build the built-in memory skill definition. */
export function memorySkill(): SkillDef {
  return {
    name: "memory",
    description:
      "Use this skill when you should remember something for later runs or " +
      "recall what an earlier run saved. MEMORY.md is the generated index; " +
      "the memory tools are not preloaded, so find them with tool_search.",
    source: "builtin",
    read: (relativePath) => {
      if (relativePath !== undefined) {
        return Promise.reject(
          new Error(`No such file in skill "memory": ${relativePath}`),
        );
      }
      return Promise.resolve(SKILL_MD);
    },
  };
}
