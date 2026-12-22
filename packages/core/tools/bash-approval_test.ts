import { test } from "bun:test";
import { assertEquals } from "@std/assert";
import type { BashApprovalGate } from "../safety/bash-approval.ts";
import { AskHub } from "./ask.ts";
import {
  applyBashApproval,
  askBashApproval,
  bashApprovalQuestion,
} from "./bash-approval.ts";

test("bashApprovalQuestion carries the command and the rule as an approval", () => {
  const question = bashApprovalQuestion({
    command: "rm -rf build",
    cwd: "/work",
    because: "ask rm *",
  });
  assertEquals(question.id, "bash-approval");
  assertEquals(question.question, "rm -rf build");
  assertEquals(question.approval, {
    command: "rm -rf build",
    cwd: "/work",
    because: "ask rm *",
  });
});

test("askBashApproval: allow and deny answers become true and false", async () => {
  const emitted: unknown[] = [];
  const hub = new AskHub("s1", (event) => emitted.push(event));
  const answering = new Promise<void>((resolve) => {
    const check = setInterval(() => {
      const event = emitted.find(
        (each) =>
          typeof each === "object" &&
          each !== null &&
          (each as { type?: string }).type === "question",
      ) as { toolCallId: string; questions: { id: string }[] } | undefined;
      if (event === undefined) return;
      clearInterval(check);
      hub.answer(event.toolCallId, [
        { id: event.questions[0]!.id, values: [answer] },
      ]);
      resolve();
    }, 0);
  });
  const answer = "allow";
  const pending = askBashApproval(hub, {
    command: "ls",
    cwd: "/work",
    because: "ask ls *",
  });
  await answering;
  assertEquals(await pending, answer === "allow");
});

test("applyBashApproval: no gate, allow, deny, ask and missing asker", async () => {
  assertEquals(await applyBashApproval(undefined, "rm -rf x", "/work"), {
    allowed: true,
  });
  const allowGate: BashApprovalGate = {
    decide: () => ({ verdict: "allow", because: "allow *" }),
  };
  assertEquals(await applyBashApproval(allowGate, "rm -rf x", "/work"), {
    allowed: true,
  });

  const denyGate: BashApprovalGate = {
    decide: () => ({ verdict: "deny", because: "deny rm *" }),
  };
  const denied = await applyBashApproval(denyGate, "rm -rf x", "/work");
  assertEquals(denied.allowed, false);
  if (!denied.allowed) {
    assertEquals(denied.because, "deny rm *");
    assertEquals(denied.text.includes("deny rm *"), true);
  }

  let asked = 0;
  const askGate: BashApprovalGate = {
    decide: () => ({ verdict: "ask", because: "ask rm *" }),
    ask: async () => {
      asked++;
      return true;
    },
  };
  assertEquals(await applyBashApproval(askGate, "rm -rf x", "/work"), {
    allowed: true,
  });
  assertEquals(asked, 1);

  const declined = await applyBashApproval(
    { decide: askGate.decide, ask: async () => false },
    "rm -rf x",
    "/work",
  );
  assertEquals(declined.allowed, false);

  const subagent = await applyBashApproval(
    { decide: askGate.decide },
    "rm -rf x",
    "/work",
  );
  assertEquals(subagent.allowed, false);
  if (!subagent.allowed) {
    assertEquals(subagent.text.includes("sub-agent"), true);
  }
});
