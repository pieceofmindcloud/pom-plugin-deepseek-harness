// The plugin's MCP tools over the DeepSeek Harness's own Remote API, and the
// agent events the POM relays (to the Chat and to OpenMausBot rooms).
//
// An "agent" is one harness Session. The launcher serves these routes on its
// loopback proxy (`/tools/...`, behind the plugin token) and the plugin
// library maps each MCP tool to one route (`src/tools.rs`). `call(endpoint,
// args)` is the launcher's `harnessCall` with the server-side session, and
// `postEvent(event)` posts to the node's `POST /api/plugin-host/event`; both
// are injected, so this file is unit tested without dsh or a node.
//
// Every route answers within a few seconds: the node gives one tool call 10 s
// and the plugin host serves one request at a time. `read_agent` therefore
// waits at most `READ_WAIT_MS` for new output; the finish of a long task comes
// as an `agent.finished` event instead of a polling loop.

import { randomUUID } from "node:crypto";

export const READ_WAIT_MS = 4_000;
const SUMMARY_CHARS = 600;
const OUTPUT_CHARS = 60_000;

/**
 * The answer text of one `session/wait` record: `{type: "event", event:
 * {seq, data: {message: {content: [{type: "text", text}]}}}}` (dsh 0.2), the
 * text blocks only (no reasoning, no tool calls, not the `stream` replay).
 */
export function recordText(record) {
  const event = record?.event ?? record;
  const content = event?.data?.message?.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("")
    .trim();
}

const recordSeq = (record) => record?.event?.seq ?? record?.seq ?? 0;

/** Text of a `session/wait` output, oldest first (the harness answers newest first). */
export function outputText(records) {
  return [...(records ?? [])]
    .sort((a, b) => recordSeq(a) - recordSeq(b))
    .map(recordText)
    .filter(Boolean)
    .join("\n\n");
}

function clip(text, chars) {
  return text.length <= chars ? text : `${text.slice(0, chars - 1)}…`;
}

/** `provider/model` or a bare model id (provider `pom`, the POM's models). */
export function modelSelection(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  const slash = text.indexOf("/");
  return slash > 0 ? { provider: text.slice(0, slash), model: text.slice(slash + 1) } : { provider: "pom", model: text };
}

function promptRequest(sessionId, text) {
  return {
    request: {
      requestId: randomUUID(),
      sessionId,
      // A message to a busy agent waits for its turn instead of steering it.
      mode: "queue",
      content: [{ type: "text", text }],
    },
  };
}

/**
 * The tool routes and the event watcher. `workspace` is the directory new
 * agents work in; `names` keeps the name each started agent was given (the
 * harness titles a Session from its first prompt).
 */
export function createToolsApi({ call, postEvent = async () => {}, workspace, log = () => {} }) {
  const names = new Map();
  /** sessionId -> {running, pending, seq} as last observed. */
  const seen = new Map();

  const name = (sessionId) => names.get(sessionId) ?? sessionId;

  async function listAgents() {
    const listed = await call("session/list", { _request: {} });
    const agents = (listed?.items ?? [])
      .filter((item) => !item.blank && item.origin !== "subagent")
      .map((item) => ({
        agent: item.sessionId,
        name: name(item.sessionId),
        running: item.running,
        live: item.agentAvailable,
        updatedAt: item.updatedAt,
      }));
    return { agents };
  }

  async function startAgent({ task, name: label, model, goal } = {}) {
    if (typeof task !== "string" || !task.trim()) throw new UserError("task is required");
    const created = await call("session/create", { request: { cwd: workspace } });
    const sessionId = created.sessionId;
    const title = typeof label === "string" && label.trim() ? label.trim() : undefined;
    if (title) {
      names.set(sessionId, title);
      await call("session/rename", { request: { sessionId, title } }).catch((error) => log(`rename ${sessionId}: ${error.message}`));
    }
    const selection = modelSelection(model);
    if (selection) await call("session/selectModel", { request: { ...selection, sessionId } });
    if (goal) {
      await call("goals/create", { agentId: sessionId, request: { objective: task.trim() } });
    } else {
      await call("session/prompt", promptRequest(sessionId, task.trim()));
    }
    seen.set(sessionId, { running: true, pending: false, seq: 0, ours: true });
    return { agent: sessionId, name: name(sessionId), goal: Boolean(goal) };
  }

  async function sendMessage(sessionId, { text } = {}) {
    if (typeof text !== "string" || !text.trim()) throw new UserError("text is required");
    await call("session/prompt", promptRequest(sessionId, text.trim()));
    const known = seen.get(sessionId);
    seen.set(sessionId, { ...(known ?? { seq: 0 }), running: true, pending: false, ours: true });
    return { agent: sessionId, queued: true };
  }

  async function readAgent(sessionId, { since } = {}) {
    const afterSeq = Number.isInteger(since) && since >= 0 ? since : undefined;
    const waited = await call("session/wait", {
      request: { sessionId, timeoutMs: READ_WAIT_MS, ...(afterSeq !== undefined ? { afterSeq } : {}) },
    });
    const state = waited.state ?? {};
    return {
      agent: sessionId,
      name: name(sessionId),
      status: state.running ? "running" : waited.reason === "input-required" ? "needs_input" : "idle",
      pendingInput: state.pendingInput ?? [],
      output: clip(outputText(waited.output?.records), OUTPUT_CHARS),
      truncated: Boolean(waited.output?.truncated),
      // Pass back as `since` to read only what comes after.
      cursor: state.cursor,
    };
  }

  async function stopAgent(sessionId) {
    await call("session/cancel", { request: { sessionId } });
    return { agent: sessionId, stopped: true };
  }

  async function listModels() {
    const catalog = await call("session/modelCatalog", {});
    return {
      default: catalog.default ? `${catalog.default.provider}/${catalog.default.model}` : undefined,
      models: (catalog.groups ?? []).flatMap((group) => group.models.map((model) => `${group.id}/${model.id}`)),
      failures: (catalog.failures ?? []).map((failure) => `${failure.id}: ${failure.message}`),
    };
  }

  async function setModel(sessionId, { model } = {}) {
    const selection = modelSelection(model);
    if (!selection) throw new UserError("model is required (provider/model, or a POM model id)");
    const chosen = await call("session/selectModel", { request: { ...selection, sessionId } });
    const selected = chosen?.selected ?? selection;
    return { agent: sessionId, model: `${selected.provider}/${selected.model}` };
  }

  async function completeGoal(sessionId) {
    const goal = await call("goals/get", { agentId: sessionId });
    const ref = goal?.ref ?? (goal?.id !== undefined ? { id: goal.id, revision: goal.revision } : undefined);
    if (!ref) throw new UserError("this agent has no goal");
    await call("goals/complete", { agentId: sessionId, ref });
    return { agent: sessionId, goal: "completed" };
  }

  /**
   * One pass of the event watcher: each agent a tool started or messaged is
   * read; a turn that ended posts `agent.finished` (with the answer's start
   * as `summary`) or `agent.failed`, and a pending approval or question posts
   * `agent.needs_input`, once per occurrence.
   */
  async function observe() {
    for (const [sessionId, before] of seen) {
      if (!before.ours) continue;
      let state;
      try {
        state = await call("session/state", { request: { sessionId } });
      } catch (error) {
        log(`state ${sessionId}: ${error.message}`);
        continue;
      }
      const pending = (state.pendingInput ?? []).length > 0;
      const now = { ...before, running: Boolean(state.running), pending, seq: state.cursor ?? before.seq };
      seen.set(sessionId, now);
      const payload = { agent: sessionId, name: name(sessionId) };
      if (pending && !before.pending) {
        await postEvent({ type: "agent.needs_input", payload: { ...payload, summary: (state.pendingInput ?? []).join(", ") } })
          .catch((error) => log(`event: ${error.message}`));
        continue;
      }
      if (before.running && !now.running && !pending) {
        let summary = "";
        let failed = false;
        try {
          const waited = await call("session/wait", { request: { sessionId, timeoutMs: 1, afterSeq: before.seq || undefined, maxMessages: 1 } });
          summary = clip(outputText(waited.output?.records), SUMMARY_CHARS);
        } catch (error) {
          failed = true;
          summary = error.message;
        }
        await postEvent({ type: failed ? "agent.failed" : "agent.finished", payload: { ...payload, summary } })
          .catch((error) => log(`event: ${error.message}`));
      }
    }
  }

  return { listAgents, startAgent, sendMessage, readAgent, stopAgent, listModels, setModel, completeGoal, observe, names, seen };
}

/** A mistake in the tool's arguments: HTTP 400 with the message. */
export class UserError extends Error {}

/**
 * Serves one `/tools/...` request; answers `{status, body}`. Unknown routes
 * are 404, argument mistakes 400 and harness failures 502, each with
 * `{error}`.
 */
export async function serveTool(api, method, path, body) {
  const url = new URL(path, "http://tools.invalid");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [root, collection, id, action] = parts;
  try {
    if (root !== "tools") return { status: 404, body: { error: "unknown route" } };
    if (collection === "models" && method === "GET" && !id) return ok(await api.listModels());
    if (collection !== "agents") return { status: 404, body: { error: "unknown route" } };
    if (!id) {
      if (method === "GET") return ok(await api.listAgents());
      if (method === "POST") return ok(await api.startAgent(body));
    } else if (!action) {
      if (method === "DELETE") return ok(await api.stopAgent(id));
    } else if (method === "POST" && action === "message") {
      return ok(await api.sendMessage(id, body));
    } else if (method === "GET" && action === "output") {
      const since = url.searchParams.get("since");
      return ok(await api.readAgent(id, { since: since === null ? undefined : Number(since) }));
    } else if (method === "POST" && action === "model") {
      return ok(await api.setModel(id, body));
    } else if (method === "POST" && action === "goal-complete") {
      return ok(await api.completeGoal(id));
    }
    return { status: 404, body: { error: "unknown route" } };
  } catch (error) {
    return { status: error instanceof UserError ? 400 : 502, body: { error: error.message } };
  }
}

function ok(value) {
  return { status: 200, body: value };
}
