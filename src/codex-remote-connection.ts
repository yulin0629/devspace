import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import WebSocket from "ws";
import { z } from "zod/v4";
import type { DevspaceConfig } from "./config-schema.js";
import { expandHomePath } from "./roots.js";

export type RemoteTarget = NonNullable<DevspaceConfig["codexRemote"]>;
type Method = "initialize" | "account/read" | "remoteControl/status/read" | "thread/start" | "thread/name/set"
  | "thread/list" | "thread/read" | "thread/resume" | "thread/turns/list" | "thread/items/list"
  | "turn/start" | "thread/queue/add" | "thread/queue/start" | "turn/steer" | "turn/interrupt";
export interface RemoteRpc {
  request(method: Method, params?: Record<string, unknown>): Promise<unknown>;
  verify(): Promise<void>;
  close(): void;
}

export class NativeRejection extends Error {}

export async function connectRemote(target: RemoteTarget): Promise<RemoteRpc> {
  const home = await realpath(expandHomePath(target.home)).catch(() => { throw new Error("Configured Codex home is unavailable."); });
  const discovery = await promisify(execFile)("codex", ["app-server", "daemon", "version"], {
    env: { ...process.env, CODEX_HOME: home }, timeout: 5000, maxBuffer: 32768,
  }).catch(() => { throw new Error("Codex daemon discovery failed."); });
  let socketPath: string;
  try {
    socketPath = z.object({ status: z.literal("running"), socketPath: z.string().regex(/^\/[^:?#%]+$/) })
      .parse(JSON.parse(discovery.stdout)).socketPath;
  } catch { throw new Error("Codex daemon discovery returned no usable control socket."); }
  const socket = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: 4000, maxPayload: 4 * 1024 * 1024 });
  const deadline = setTimeout(() => socket.terminate(), 25_000);
  let verified = false;
  let sequence = 0;
  let pending: { id: number; resolve(value: unknown): void; reject(error: Error): void } | undefined;
  socket.on("error", () => pending?.reject(new Error("Codex connection failed.")));
  socket.on("close", () => pending?.reject(new Error("Codex disconnected.")));
  socket.on("message", (bytes) => {
    try {
      const message = JSON.parse(bytes.toString());
      if (message.method) {
        const accountChanged = message.method === "account/updated" && message.params?.reason !== "workspaceRoutingReady";
        const remoteChanged = message.method === "remoteControl/status/changed" &&
          (message.params?.environmentId !== target.environmentId || message.params?.status !== "connected");
        if (verified && (accountChanged || remoteChanged)) socket.terminate();
        // User approvals belong to the native client. Never acknowledge an approval on its behalf.
        return;
      }
      if (!pending || message.id !== pending.id) return;
      if (message.error) pending.reject(new NativeRejection(`Codex rejected the request (RPC ${Number(message.error.code)}).`));
      else pending.resolve(message.result);
    } catch { socket.terminate(); }
  });

  async function request(method: Method, params: Record<string, unknown> = {}) {
    if (socket.readyState !== WebSocket.OPEN || pending) throw new Error("Codex connection is unavailable.");
    const timer = setTimeout(() => socket.terminate(), 5000);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const id = ++sequence;
        pending = { id, resolve, reject };
        socket.send(JSON.stringify({ id, method, params }));
      });
    } finally { clearTimeout(timer); pending = undefined; }
  }
  async function verify() {
    const identity = await request("account/read", { refreshToken: false });
    const remote = await request("remoteControl/status/read");
    if (!z.object({ account: z.object({ type: z.literal("chatgpt") }), userId: z.literal(target.userId),
      workspaceRouting: z.object({ chatgptAccountId: z.literal(target.accountId) }) }).safeParse(identity).success
      || !z.object({ status: z.literal("connected"), environmentId: z.literal(target.environmentId) }).safeParse(remote).success) {
      throw new Error("Codex Remote account or connected environment does not match the authorized target.");
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", () => reject(new Error("Cannot connect to the existing Codex daemon.")));
    });
    const init = await request("initialize", {
      clientInfo: { name: "devspace", version: "1" }, capabilities: { experimentalApi: true },
    });
    if (!z.object({ codexHome: z.literal(home) }).safeParse(init).success) throw new Error("Unexpected Codex home.");
    socket.send(JSON.stringify({ method: "initialized" }));
    await verify();
    verified = true;
    return { request, verify, close: () => { clearTimeout(deadline); socket.close(); } };
  } catch (error) { clearTimeout(deadline); socket.terminate(); throw error; }
}
