import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { registerCodexRemote } from "./codex-remote.js";
import type { RemoteTarget } from "./codex-remote-connection.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";

test("Remote dispatch receipts and isolation across independent Unix socket connections", { skip: process.platform === "win32" }, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "devspace-remote-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "project");
  const other = join(temp, "outside");
  await Promise.all([mkdir(root), mkdir(other)]);
  const socket = join(temp, "s");
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  http.listen(socket);
  await once(http, "listening");
  t.after(() => { ws.close(); http.close(); });
  // Stand in for native daemon discovery via its public CLI, using this test's socket only.
  await writeFile(join(temp, "codex"), '#!/bin/sh\n[ "$*" = "app-server daemon version" ] || exit 1\nprintf \'%s\\n\' "$DISCOVERY_FIXTURE"\n', { mode: 0o700 });
  const oldPath = process.env.PATH;
  const oldDiscovery = process.env.DISCOVERY_FIXTURE;
  process.env.PATH = temp + delimiter + oldPath;
  process.env.DISCOVERY_FIXTURE = JSON.stringify({ status: "running", socketPath: socket });
  t.after(() => {
    process.env.PATH = oldPath;
    if (oldDiscovery === undefined) delete process.env.DISCOVERY_FIXTURE;
    else process.env.DISCOVERY_FIXTURE = oldDiscovery;
  });
  const target: RemoteTarget = { home: temp, userId: "owner", accountId: "account", environmentId: "env",
    sandbox: "read-only", gatewayGrants: ["grant", "second"], roots: [root] };
  const threadId = randomUUID();
  const history: { id: string; status: string; key: string }[] = [];
  let identity = "owner", account = "account", environmentId = "env", nativeRoot = root;
  let dropAck = true, starts = 0, submissions = 0, interruptions = 0;
  let sandbox = "readOnly";
  let queueKey = "";
  const nativeThread = () => ({ id: threadId, cwd: nativeRoot, ephemeral: false, status: { type: "active" },
    environments: [{ cwd: nativeRoot, environmentId: "local", runtimeWorkspaceRoots: [nativeRoot] }] });
  const opened = () => ({ thread: nativeThread(), cwd: nativeRoot, runtimeWorkspaceRoots: [nativeRoot], sandbox: { type: sandbox },
    approvalsReviewer: "user", approvalPolicy: "on-request" });
  ws.on("connection", (client) => client.on("message", (bytes) => {
    const { id, method, params } = JSON.parse(bytes.toString());
    if (method === "initialized") return;
    let result: unknown;
    switch (method) {
      case "initialize": result = { codexHome: temp }; break;
      case "account/read": result = { userId: identity, account: { type: "chatgpt" }, workspaceRouting: { chatgptAccountId: account } }; break;
      case "remoteControl/status/read": result = { status: "connected", environmentId }; break;
      case "thread/start":
        starts++;
        assert.equal(params.model, undefined);
        assert.equal(params.ephemeral, false);
        result = opened(); break;
      case "thread/name/set": result = {}; break;
      case "turn/start":
        submissions++;
        assert.equal(params.effort, undefined);
        history.unshift({ id: randomUUID(), status: "inProgress", key: params.clientUserMessageId });
        if (dropAck) { dropAck = false; client.terminate(); return; }
        result = { turn: history[0] }; break;
      case "thread/list":
        assert.equal(params.currentAccountOnly, true);
        result = { data: params.cwd === nativeRoot && params.includedThreadIds.includes(threadId) ? [nativeThread()] : [] }; break;
      case "thread/read": result = { thread: nativeThread() }; break;
      case "thread/resume": result = opened(); break;
      case "thread/turns/list": result = { data: history.slice(0, params.limit) }; break;
      case "thread/items/list": {
        const turn = history.find(v => v.id === params.turnId)!;
        result = { data: [{ turnId: turn.id, item: { type: "agentMessage", phase: "final_answer", text: "a".repeat(8100) } },
          { turnId: turn.id, item: { type: "userMessage", clientId: turn.key } }] }; break;
      }
      case "turn/steer": assert.equal(params.expectedTurnId, history[0].id); result = { turnId: history[0].id }; break;
      case "turn/interrupt":
        assert.equal(params.turnId, history[0].id);
        interruptions++;
        history[0].status = "interrupted"; result = {}; break;
      case "thread/queue/add":
        queueKey = params.clientUserMessageId;
        result = { queuedSubmission: { id: "ours", clientUserMessageId: queueKey } }; break;
      case "thread/queue/start":
        assert.equal(params.queuedSubmissionId, "ours");
        history.unshift({ id: randomUUID(), status: "inProgress", key: queueKey });
        result = { turn: history[0] }; break;
      default: throw new Error("Unexpected native request: " + method);
    }
    client.send(JSON.stringify({ id, result }));
  }));
  type Inputs = Record<string, unknown>;
  type Handler = (args: Inputs, extra: Inputs) => Promise<{ structuredContent: Record<string, unknown> }>;
  const handlers = new Map<string, Handler>();
  const server = { registerTool(name: string, _schema: unknown, handle: Handler) { handlers.set(name, handle); } };
  registerCodexRemote(server as unknown as McpRegistrationTarget, { async getWorkspace(id) {
    const path = id === "outside" ? other : root;
    return { id, root: path, canonicalRoot: path, mode: "checkout", skills: [], skillDiagnostics: [], agentProfiles: [] };
  } }, target, join(temp, "state"));
  const call = async (op: string, args: Inputs, grant = "grant", write = true, clientId = "static-bearer") =>
    (await handlers.get("codex_remote_" + op)!({ workspace_id: "w", ...args },
      { authInfo: { clientId }, _meta: { "devspace/dispatch": { grant, write } } })).structuredContent;
  const request_id = randomUUID();
  const start = { request_id, issue: "TEST-1", title: "Example", task: "Read this project" };
  await assert.rejects(call("start", start, "grant", false));
  await assert.rejects(call("start", start, "foreign"));
  await assert.rejects(call("start", start, "grant", true, "other-client"));
  await assert.rejects(call("start", { ...start, workspace_id: "outside" }));
  for (const field of ["user", "account", "environment"]) {
    identity = field === "user" ? "wrong" : "owner";
    account = field === "account" ? "wrong" : "account";
    environmentId = field === "environment" ? "wrong" : "env";
    await assert.rejects(call("start", start), /authorized target/);
  }
  environmentId = "env";
  assert.equal(starts, 0);
  await Promise.all([call("start", start), call("start", start)]);
  const recovered = await call("start", start);
  assert.equal(recovered.thread_id, threadId);
  assert.equal(recovered.turn_id, history[0].id);
  assert.equal(starts, 1);
  assert.equal(submissions, 1);
  await assert.rejects(call("start", { ...start, task: "changed" }));
  await assert.rejects(call("status", { request_id }, "second", false));
  await assert.rejects(call("status", { request_id, workspace_id: "other-handle" }));
  nativeRoot = other;
  await assert.rejects(call("status", { request_id }), /workspace/);
  nativeRoot = root;
  const ids = { thread_id: threadId, turn_id: recovered.turn_id };
  const command = { ...ids, request_id: randomUUID(), task: "clarify", mode: "steer" };
  await assert.rejects(call("followup", { ...command, turn_id: randomUUID() }));
  sandbox = "dangerFullAccess";
  await assert.rejects(call("followup", command));
  sandbox = "readOnly";
  assert.equal((await call("followup", command)).turn_id, recovered.turn_id);
  await assert.rejects(call("followup", { ...command, mode: "new_turn", request_id: randomUUID() }));
  const stop = { ...ids, request_id: randomUUID() };
  await assert.rejects(call("interrupt", { ...stop, thread_id: randomUUID() }));
  assert.equal((await call("interrupt", stop)).status, "interrupt_requested");
  assert.equal((await call("interrupt", stop)).status, "interrupted");
  assert.equal(interruptions, 1);
  const next = await call("followup", { ...command, mode: "new_turn", request_id: randomUUID() });
  assert.notEqual(next.turn_id, recovered.turn_id);
  assert.equal(next.turn_id, history[0].id);
  await assert.rejects(call("interrupt", { ...stop, request_id: randomUUID() }));
  history[0].status = "completed";
  const done = await call("status", { request_id: next.request_id }, "grant", false);
  assert.equal(done.result, "a".repeat(8000));
  assert.equal(done.truncated, true);
});
