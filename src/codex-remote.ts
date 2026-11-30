import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { z } from "zod/v4";
import { connectRemote, NativeRejection, type RemoteRpc, type RemoteTarget } from "./codex-remote-connection.js";
import { openDatabase, type SqliteDatabase } from "./db/client.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import { resolveCanonicalAllowedPath } from "./roots.js";
import type { WorkspaceRegistry } from "./workspaces.js";

const id = z.uuid();
const task = z.string().trim().min(1).max(16000);
const base = { workspace_id: z.string().min(1).max(128), request_id: id.describe("Unique operation key. Reuse after timeout.") };
const start = z.object({ ...base, issue: z.string().regex(/^[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,11}$/),
  title: z.string().trim().min(1).max(100), task, model: z.string().min(1).max(100).optional(),
  effort: z.string().trim().min(1).max(64).optional() });
const existing = { ...base, thread_id: id, turn_id: id };
const follow = z.object({ ...existing, mode: z.enum(["steer", "new_turn"]), task });
const interrupt = z.object(existing);
const status = z.object(base);
type Action = { kind: "start"; args: z.infer<typeof start> } | { kind: "followup"; args: z.infer<typeof follow> }
  | { kind: "interrupt"; args: z.infer<typeof interrupt> } | { kind: "status"; args: z.infer<typeof status> };

const environment = z.object({ environmentId: z.literal("local"), cwd: z.string(), runtimeWorkspaceRoots: z.array(z.string()) });
const thread = z.object({ id, cwd: z.string(), ephemeral: z.literal(false), environments: z.array(environment).nullish(), status: z.object({ type: z.string() }) });
const turn = z.object({ id, status: z.enum(["inProgress", "completed", "failed", "interrupted"]) });
const item = z.object({ type: z.string(), clientId: z.string().nullish(), text: z.string().optional(),
  phase: z.string().nullish(), moderation: z.unknown().nullish() });
const itemPage = z.object({ data: z.array(z.object({ item, turnId: id })), nextCursor: z.string().nullish() });
type Row = { issue: string; signature: string; thread_id: string | null; turn_id: string | null; state: string; kind: string };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function ownedThread(rpc: RemoteRpc, threadId: string, root: string) {
  const listed = await rpc.request("thread/list", {
    includedThreadIds: [threadId], currentAccountOnly: true, cwd: root, limit: 1,
  });
  const match = z.object({ data: z.array(thread) }).parse(listed).data[0];
  if (match?.id !== threadId || match.cwd !== root) throw new Error("Thread unavailable in this account and workspace.");
  const result = z.object({ thread }).parse(await rpc.request("thread/read", { threadId })).thread;
  if (result.id !== threadId || result.cwd !== root) throw new Error("Thread no longer belongs to this workspace.");
  return result;
}

async function turns(rpc: RemoteRpc, threadId: string, limit: number, cursor?: string) {
  return z.object({ data: z.array(turn), nextCursor: z.string().nullish() }).parse(await rpc.request("thread/turns/list",
    { threadId, limit, sortDirection: "desc", itemsView: "notLoaded", cursor }));
}

async function items(rpc: RemoteRpc, threadId: string, turnId: string, cursor?: string) {
  const page = itemPage.parse(await rpc.request("thread/items/list", {
    threadId, turnId, limit: 24, deferOutput: { commandExecution: true, mcpToolCall: true }, sortDirection: "desc", cursor,
  }));
  if (page.data.some(entry => entry.turnId !== turnId)) throw new Error("Unexpected turn in Codex history.");
  return page;
}

async function snapshot(rpc: RemoteRpc, row: Row, requestId: string, root: string) {
  const receipt = { issue: row.issue, request_id: requestId, thread_id: row.thread_id, turn_id: row.turn_id, operation: row.kind, delivery: row.state };
  if (!row.thread_id || row.state === "rejected") return { ...receipt, status: row.state };
  await ownedThread(rpc, row.thread_id, root);
  // Native history stays authoritative. Page headers separately from items so shell output never fills the response.
  let turnCursor: string | undefined;
  for (let page = 0; page < 4; page++) {
    const history = await turns(rpc, row.thread_id, 16, turnCursor);
    for (const entry of (row.turn_id ? history.data : history.data.slice(0, 4))) {
      if (row.turn_id && entry.id !== row.turn_id) continue;
      if (row.turn_id === entry.id && entry.status !== "completed") return { ...receipt, status: entry.status };
      let matched = row.turn_id === entry.id;
      let answer: string | undefined;
      let finalSeen = false;
      let cursor: string | undefined;
      for (let i = 0; i < 4; i++) {
        const data = await items(rpc, row.thread_id, entry.id, cursor);
        for (const { item: message } of data.data) {
          if (message.type === "userMessage" && message.clientId === requestId) matched = true;
          if (!finalSeen && message.type === "agentMessage" && (message.phase === "final_answer" || message.phase == null)) {
            finalSeen = true;
            if (!message.moderation) answer = message.text;
          }
        }
        cursor = data.nextCursor ?? undefined;
        if (!cursor || (matched && (finalSeen || entry.status !== "completed"))) break;
      }
      if (matched) {
        const found = { ...receipt, turn_id: entry.id, status: entry.status };
        if (entry.status !== "completed") return found;
        if (answer === undefined) return { ...found, result_unavailable: true };
        return { ...found, result: answer.slice(0, 8000), truncated: answer.length > 8000 };
      }
    }
    turnCursor = history.nextCursor ?? undefined;
    if (!row.turn_id && (history.data.length > 4 || turnCursor)) return { ...receipt, status: "history_unavailable" };
    if (!turnCursor || !row.turn_id) break;
  }
  return { ...receipt, status: row.turn_id ? "history_unavailable" : row.state };
}

const approvals = { approvalPolicy: "on-request", approvalsReviewer: "user" } as const;
function validateOpened(value: unknown, root: string, sandbox: RemoteTarget["sandbox"]) {
  const opened = z.object({ thread, runtimeWorkspaceRoots: z.array(z.literal(root)).length(1), cwd: z.literal(root), approvalPolicy: z.literal("on-request"),
    approvalsReviewer: z.literal("user"), sandbox: z.object({ type: z.enum(["workspaceWrite", "readOnly"]),
      networkAccess: z.literal(false).optional(), writableRoots: z.array(z.literal(root)).optional() }) }).parse(value);
  if ((sandbox === "read-only" && opened.sandbox.type !== "readOnly") || opened.thread.cwd !== root ||
      opened.thread.environments?.length !== 1 || opened.thread.environments[0].cwd !== root ||
      opened.thread.environments[0].runtimeWorkspaceRoots.length !== 1 || opened.thread.environments[0].runtimeWorkspaceRoots[0] !== root) {
    throw new Error("Native workspace or permissions differ from the authorized workspace.");
  }
  return opened.thread.id;
}

async function operate(db: SqliteDatabase, rpc: RemoteRpc, scope: string, root: string, action: Action, sandbox: RemoteTarget["sandbox"]) {
  // An optional capability table in the existing store. Older installations can still open the same database.
  db.exec(`CREATE TABLE IF NOT EXISTS codex_remote_requests (
    scope TEXT NOT NULL, request_id TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL,
    issue TEXT NOT NULL, thread_id TEXT, turn_id TEXT, state TEXT NOT NULL, PRIMARY KEY(scope, request_id));
    CREATE INDEX IF NOT EXISTS codex_remote_thread ON codex_remote_requests(scope, thread_id, turn_id)`);
  const policy = { sandbox, ...approvals };
  const key = action.args.request_id;
  const get = () => db.prepare("SELECT * FROM codex_remote_requests WHERE scope=? AND request_id=?").get(scope, key) as Row | undefined;
  const previous = get();
  const save = (threadId: string | null, turnId: string | null, state: string) => db.prepare(
    `UPDATE codex_remote_requests SET thread_id=COALESCE(thread_id, ?), turn_id=COALESCE(turn_id, ?),
     state=CASE WHEN state='accepted' AND turn_id IS NOT NULL THEN state ELSE ? END WHERE scope=? AND request_id=?`
  ).run(threadId, turnId, state, scope, key);
  const signature = hash(action);
  if (action.kind === "status" || previous) {
    if (!previous) throw new Error("Unknown request for this grant and workspace.");
    if (action.kind !== "status" && previous.signature !== signature) throw new Error("Request key already used for different input.");
    const result = await snapshot(rpc, previous, key, root);
    await rpc.verify();
    if (!previous.turn_id && result.turn_id) {
      db.prepare("UPDATE codex_remote_requests SET turn_id=?, state='accepted' WHERE scope=? AND request_id=? AND turn_id IS NULL")
        .run(result.turn_id, scope, key);
      return { ...result, delivery: "accepted" };
    }
    return result;
  }

  let issue: string;
  let threadId: string | null = null;
  let turnId: string | null = null;
  if (action.kind === "start") issue = action.args.issue;
  else {
    const input = action.args;
    threadId = input.thread_id;
    const owned = db.prepare("SELECT issue FROM codex_remote_requests WHERE scope=? AND thread_id=? AND turn_id=? AND state='accepted'")
      .get(scope, threadId, input.turn_id) as {issue: string} | undefined;
    if (!owned) throw new Error("Unknown turn for this grant and workspace.");
    issue = owned.issue;
    await ownedThread(rpc, threadId, root);
    const latest = (await turns(rpc, threadId, 1)).data[0];
    const needsActive = action.kind === "interrupt" || action.args.mode === "steer";
    if (latest?.id !== input.turn_id || (latest.status === "inProgress") !== needsActive) {
      throw new Error("Turn changed. Check status before submitting another action.");
    }
    if (action.kind === "followup") {
      await rpc.verify();
      if (validateOpened(await rpc.request("thread/resume", { threadId, excludeTurns: true }), root, sandbox) !== threadId) {
        throw new Error("Unexpected resumed thread.");
      }
    } else turnId = input.turn_id;
  }
  await rpc.verify();
  // Reserve before the first dispatch. Crashes and transport loss never authorize a second send.
  const claimed = db.prepare(`INSERT INTO codex_remote_requests(scope,request_id,kind,signature,issue,thread_id,turn_id,state)
    VALUES(?,?,?,?,?,?,?,'unconfirmed') ON CONFLICT DO NOTHING`).run(scope, key,
      action.kind === "followup" ? action.args.mode : action.kind, signature, issue, threadId, turnId);
  if (!claimed.changes) return operate(db, rpc, scope, root, action, sandbox);
  let state = "accepted";
  try {
    if (action.kind === "start") {
      threadId = validateOpened(await rpc.request("thread/start", { cwd: root, runtimeWorkspaceRoots: [root],
        environments: [{ environmentId: "local", cwd: root, runtimeWorkspaceRoots: [root] }],
        ephemeral: false, historyMode: "paginated", model: action.args.model, ...policy }), root, sandbox);
      save(threadId, null, "unconfirmed");
      await rpc.request("thread/name/set", { threadId, name: issue + " " + action.args.title });
    }
    await rpc.verify();
    if (action.kind === "interrupt") {
      await rpc.request("turn/interrupt", { threadId, turnId: action.args.turn_id });
      turnId = action.args.turn_id;
      state = "interrupt_requested";
    } else {
      const message = { threadId, input: [{ type: "text", text: action.args.task, text_elements: [] }], clientUserMessageId: key };
      if (action.kind === "start") {
        turnId = z.object({ turn }).parse(await rpc.request("turn/start", { ...message, effort: action.args.effort })).turn.id;
      } else if (action.args.mode === "steer") {
        const response = await rpc.request("turn/steer", { ...message, expectedTurnId: action.args.turn_id });
        turnId = z.object({ turnId: z.literal(action.args.turn_id) }).parse(response).turnId;
      } else {
        // turn/start can silently steer a racing mobile turn. Queued input always starts a separate turn.
        const { queuedSubmission } = z.object({ queuedSubmission: z.object({ id: z.string().min(1), clientUserMessageId: z.literal(key) }) })
          .parse(await rpc.request("thread/queue/add", message));
        state = "queued";
        save(threadId, null, state);
        // An interrupted thread can have a paused queue. Select only our own submission.
        // A busy/missing response also occurs when the daemon already dispatched it.
        try {
          const response = await rpc.request("thread/queue/start", { threadId, queuedSubmissionId: queuedSubmission.id });
          turnId = z.object({ turn }).parse(response).turn.id;
          state = "accepted";
        } catch { /* Reconcile the acknowledged queue entry by clientUserMessageId on status. */ }
      }
    }
    save(threadId, turnId, state);
  } catch (error) {
    state = error instanceof NativeRejection ? "rejected" : "unconfirmed";
    save(threadId, turnId, state);
  }
  return { request_id: key, issue, thread_id: threadId, turn_id: turnId, status: state };
}

export function registerCodexRemote(server: McpRegistrationTarget, workspaces: Pick<WorkspaceRegistry, "getWorkspace">,
  target: RemoteTarget, stateDir: string) {
  const run = async (action: Action, extra: {authInfo?: {clientId: string}; _meta?: Record<string, unknown>}) => {
    const authority = z.object({ grant: z.string().min(1).max(128), write: z.boolean() }).safeParse(extra._meta?.["devspace/dispatch"]);
    if (extra.authInfo?.clientId !== "static-bearer" || !authority.success || !target.gatewayGrants.includes(authority.data.grant) || (action.kind !== "status" && !authority.data.write)) {
      throw new Error("Codex Remote requires the authorized gateway action.");
    }
    const workspace = await workspaces.getWorkspace(action.args.workspace_id);
    const root = await resolveCanonicalAllowedPath(workspace.root, workspace.root, target.roots);
    if (root !== workspace.root || root !== await realpath(workspace.root)) throw new Error("Workspace root changed.");
    const scope = hash([authority.data.grant, target.userId, target.accountId, target.environmentId, workspace.id, root]);
    const rpc = await connectRemote(target);
    try {
      const db = openDatabase(stateDir);
      try {
        const result = await operate(db.sqlite, rpc, scope, root, action, target.sandbox);
        return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } finally { db.close(); }
    } catch (error) {
      if (error instanceof z.ZodError) throw new Error("Unexpected native Codex response.");
      throw error;
    } finally { rpc.close(); }
  };
  const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  server.registerTool("codex_remote_start", { description: "Start an explicitly approved persistent Codex Remote task for a Linear issue on this machine.",
    inputSchema: start.shape, annotations: write }, (args, extra) => run({ kind: "start", args }, extra));
  server.registerTool("codex_remote_status", { description: "Read the native turn state and bounded final result for a dispatch request.",
    inputSchema: status.shape, annotations: { readOnlyHint: true } }, (args, extra) => run({ kind: "status", args }, extra));
  server.registerTool("codex_remote_followup", { description: "Steer the specified active turn, or submit a separate turn after the previous turn finishes.",
    inputSchema: follow.shape, annotations: write }, (args, extra) => run({ kind: "followup", args }, extra));
  server.registerTool("codex_remote_interrupt", { description: "Request interruption of the specified active Codex Remote turn.",
    inputSchema: interrupt.shape, annotations: write }, (args, extra) => run({ kind: "interrupt", args }, extra));
}
