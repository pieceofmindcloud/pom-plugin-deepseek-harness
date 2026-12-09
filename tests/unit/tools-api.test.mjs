import assert from "node:assert/strict";
import test from "node:test";
import { createToolsApi, modelSelection, outputText, recordText, serveTool } from "../../runtime/tools-api.mjs";

function fakeHarness(answers = {}) {
  const calls = [];
  const call = async (endpoint, args) => {
    calls.push([endpoint, args]);
    const answer = answers[endpoint];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(args) : answer ?? {};
  };
  return { calls, call };
}

test("start_agent creates a session in the workspace, names it, picks its model and queues the task", async () => {
  const harness = fakeHarness({ "session/create": { sessionId: "s1" } });
  const api = createToolsApi({ call: harness.call, workspace: "/w" });
  const started = await api.startAgent({ task: " fix the tests ", name: "#engenharia fix", model: "glm-5" });
  assert.deepEqual(started, { agent: "s1", name: "#engenharia fix", goal: false });
  const [create, rename, model, prompt] = harness.calls;
  assert.deepEqual(create, ["session/create", { request: { cwd: "/w" } }]);
  assert.deepEqual(rename, ["session/rename", { request: { sessionId: "s1", title: "#engenharia fix" } }]);
  assert.deepEqual(model, ["session/selectModel", { request: { provider: "pom", model: "glm-5", sessionId: "s1" } }]);
  assert.equal(prompt[0], "session/prompt");
  assert.equal(prompt[1].request.mode, "queue");
  assert.deepEqual(prompt[1].request.content, [{ type: "text", text: "fix the tests" }]);
});

test("a goal is created with the goal service instead of a prompt", async () => {
  const harness = fakeHarness({ "session/create": { sessionId: "s2" } });
  const api = createToolsApi({ call: harness.call, workspace: "/w" });
  await api.startAgent({ task: "all tests pass", goal: true });
  assert.deepEqual(harness.calls.at(-1), ["goals/create", { agentId: "s2", request: { objective: "all tests pass" } }]);
});

test("model names: a bare id is a POM model, provider/model is kept", () => {
  assert.deepEqual(modelSelection("glm"), { provider: "pom", model: "glm" });
  assert.deepEqual(modelSelection("deepseek/deepseek-v4"), { provider: "deepseek", model: "deepseek-v4" });
  assert.equal(modelSelection(" "), undefined);
});

test("read_agent returns the answers oldest first, without the reasoning, and a cursor", async () => {
  const harness = fakeHarness({
    "session/wait": {
      reason: "idle",
      state: { running: false, cursor: 9, pendingInput: [] },
      output: {
        truncated: false,
        records: [
          { type: "event", event: { type: "assistant/message", seq: 8, data: { message: { role: "assistant", content: [{ type: "text", text: "done" }] }, stream: [{ texts: ["replay"] }] } } },
          { type: "event", event: { type: "assistant/message", seq: 5, data: { message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "toolCall", name: "x" }, { type: "text", text: "working" }] }, stream: [{ texts: ["replay"] }] } } },
        ],
      },
    },
  });
  const api = createToolsApi({ call: harness.call, workspace: "/w" });
  const read = await api.readAgent("s1", { since: 4 });
  assert.equal(read.status, "idle");
  assert.equal(read.output, "working\n\ndone");
  assert.equal(read.cursor, 9);
  assert.equal(harness.calls[0][1].request.afterSeq, 4);
});

test("record text ignores tool calls and odd shapes", () => {
  assert.equal(recordText({ event: { data: { message: { content: "plain" } } } }), "plain");
  assert.equal(recordText({ event: { data: { message: { content: [{ type: "toolCall", text: "x" }] } } } }), "");
  assert.equal(recordText({ event: { type: "user/message", data: {} } }), "");
  assert.equal(outputText(undefined), "");
});

test("the watcher posts agent.finished once when a started agent's turn ends", async () => {
  let running = true;
  const harness = fakeHarness({
    "session/create": { sessionId: "s1" },
    "session/state": () => ({ running, cursor: running ? 3 : 7, pendingInput: [] }),
    "session/wait": { reason: "idle", state: {}, output: { records: [{ type: "event", event: { type: "assistant/message", seq: 6, data: { message: { role: "assistant", content: [{ type: "text", text: "tests pass" }] }, stream: [{ texts: ["replay"] }] } } }] } },
  });
  const events = [];
  const api = createToolsApi({ call: harness.call, workspace: "/w", postEvent: async (event) => events.push(event) });
  await api.startAgent({ task: "fix", name: "#engenharia fix" });
  await api.observe();
  assert.equal(events.length, 0);
  running = false;
  await api.observe();
  await api.observe();
  assert.deepEqual(events, [{ type: "agent.finished", payload: { agent: "s1", name: "#engenharia fix", summary: "tests pass" } }]);
});

test("the watcher posts agent.needs_input for a pending approval", async () => {
  const harness = fakeHarness({
    "session/create": { sessionId: "s1" },
    "session/state": { running: true, cursor: 2, pendingInput: ["approval"] },
  });
  const events = [];
  const api = createToolsApi({ call: harness.call, workspace: "/w", postEvent: async (event) => events.push(event) });
  await api.startAgent({ task: "deploy" });
  await api.observe();
  await api.observe();
  assert.deepEqual(events.map((event) => [event.type, event.payload.summary]), [["agent.needs_input", "approval"]]);
});

test("routes: argument mistakes are 400, harness failures 502, unknown routes 404", async () => {
  const harness = fakeHarness({ "session/cancel": new Error("no such session") });
  const api = createToolsApi({ call: harness.call, workspace: "/w" });
  assert.equal((await serveTool(api, "POST", "/tools/agents", {})).status, 400);
  assert.equal((await serveTool(api, "DELETE", "/tools/agents/x", {})).status, 502);
  assert.equal((await serveTool(api, "GET", "/tools/nope", {})).status, 404);
  const listed = await serveTool(api, "GET", "/tools/agents", {});
  assert.equal(listed.status, 200);
  assert.deepEqual(harness.calls.at(-1), ["session/list", { _request: {} }]);
});
