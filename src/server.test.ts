import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type ServerConfig, type ToolMode } from "./config.js";
import type { LocalAgentProviderAvailability } from "./local-agent-availability.js";
import { buildLocalAgentProviderStatuses } from "./local-agent-catalog.js";
import type { SubagentsConfig } from "./local-agent-config.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createMcpServer, createServer } from "./server.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";

const execFileAsync = promisify(execFile);

test("tool modes expose the expected host-facing tool surface", async (t) => {
  const cases: Array<{
    mode: ToolMode;
    expected: string[];
  }> = [
    {
      mode: "claude",
      expected: ["open_workspace", "list_skills", "read", "write", "edit", "bash", "show_changes"],
    },
    {
      mode: "codex",
      expected: ["open_workspace", "list_skills", "read", "apply_patch", "exec_command", "write_stdin", "show_changes"],
    },
  ];

  for (const { mode, expected } of cases) {
    await t.test(mode, async (nested) => {
      const context = await fixture(nested, { toolMode: mode, uiEnabled: false });
      const tools = await context.client.listTools();

      assert.deepEqual(
        tools.tools.map((tool) => tool.name).sort(),
        expected.sort(),
      );
    });
  }
});

test("model-facing tool schemas use snake_case recursively", async (t) => {
  for (const toolMode of ["claude", "codex"] as const) {
    await t.test(toolMode, async (nested) => {
      const context = await fixture(nested, { toolMode, uiEnabled: false });
      const tools = await context.client.listTools();
      const invalidPaths = tools.tools.flatMap((tool) => [
        ...schemaPropertyPaths(tool.inputSchema)
          .filter(({ key }) => !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))
          .map(({ path }) => `${tool.name}.input.${path}`),
        ...schemaPropertyPaths(tool.outputSchema)
          .filter(({ key }) => !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key))
          .map(({ path }) => `${tool.name}.output.${path}`),
      ]);

      assert.deepEqual(invalidPaths, []);
    });
  }
});

test("Codex process tools bound model-facing yield windows to 12 seconds", async (t) => {
  const context = await fixture(t, { toolMode: "codex", uiEnabled: false });
  const tools = await context.client.listTools();

  for (const toolName of ["exec_command", "write_stdin"] as const) {
    const tool = tools.tools.find(({ name }) => name === toolName);
    const yieldSchema = tool?.inputSchema?.properties?.yield_time_ms as {
      maximum?: number;
      description?: string;
    } | undefined;

    assert.equal(yieldSchema?.maximum, 12_000);
    assert.match(yieldSchema?.description ?? "", /maximum 12000/i);
  }
});

test("Codex process tools keep model-facing inputs minimal", async (t) => {
  const context = await fixture(t, { toolMode: "codex", uiEnabled: false });
  const tools = await context.client.listTools();
  const execTool = tools.tools.find(({ name }) => name === "exec_command");
  const stdinTool = tools.tools.find(({ name }) => name === "write_stdin");
  const execProperties = execTool?.inputSchema?.properties ?? {};
  const stdinProperties = stdinTool?.inputSchema?.properties ?? {};

  assert.ok("workdir" in execProperties);
  assert.equal("working_directory" in execProperties, false);
  assert.equal("columns" in execProperties, false);
  assert.equal("rows" in execProperties, false);
  assert.equal("columns" in stdinProperties, false);
  assert.equal("rows" in stdinProperties, false);

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "codex-workdir"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");
  await mkdir(join(context.project, "nested"));

  const result = structuredContent(await context.client.callTool({
    name: "exec_command",
    arguments: {
      workspace_id: workspaceId,
      cmd: `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.cwd())"`,
      workdir: "nested",
    },
  }));
  assert.match(result.output as string, /nested/i);
});

test("Codex process results expose only actionable process state", async (t) => {
  const context = await fixture(t, { toolMode: "codex", uiEnabled: false });
  const tools = await context.client.listTools();
  const execTool = tools.tools.find(({ name }) => name === "exec_command");
  const outputProperties = execTool?.outputSchema?.properties ?? {};

  assert.ok("output" in outputProperties);
  assert.ok("wall_time_seconds" in outputProperties);
  assert.ok("session_id" in outputProperties);
  assert.ok("exit_code" in outputProperties);
  assert.ok("signal" in outputProperties);
  assert.ok("original_token_count" in outputProperties);
  assert.equal("result" in outputProperties, false);
  assert.equal("running" in outputProperties, false);
  assert.equal("wall_time_ms" in outputProperties, false);
  assert.equal("output_truncated" in outputProperties, false);

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "codex-output"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  const response = await context.client.callTool({
    name: "exec_command",
    arguments: {
      workspace_id: workspaceId,
      cmd: "printf hello",
    },
  });
  const result = structuredContent(response);
  assert.equal(result.output, "hello");
  assert.equal(result.exit_code, 0);
  assert.equal(typeof result.wall_time_seconds, "number");
  assert.equal("session_id" in result, false);
  assert.equal("running" in result, false);
  assert.equal("output_truncated" in result, false);
  const content = response.content as Array<{ type: string; text?: string }> | undefined;
  assert.match(content?.find((block) => block.type === "text")?.text ?? "", /Output:\nhello/);
});

test("apply_patch returns only a concise acknowledgement", async (t) => {
  const context = await fixture(t, { toolMode: "codex", uiEnabled: false });
  const tools = await context.client.listTools();
  const tool = tools.tools.find(({ name }) => name === "apply_patch");
  const outputProperties = tool?.outputSchema?.properties ?? {};

  assert.deepEqual(Object.keys(outputProperties).sort(), ["result"]);

  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "codex-patch"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  const response = structuredContent(await context.client.callTool({
    name: "apply_patch",
    arguments: {
      workspace_id: workspaceId,
      patch: "*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch",
    },
  }));
  assert.deepEqual(Object.keys(response), ["result"]);
  assert.match(response.result as string, /A note\.txt/);
  assert.equal(await readFile(join(context.project, "note.txt"), "utf8"), "hello\n");
});

test("Claude edit and bash tools accept snake_case runtime inputs", async (t) => {
  const context = await fixture(t, { toolMode: "claude", uiEnabled: false });
  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "snake-case-claude"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  await writeFile(join(context.project, "note.txt"), "before\n");
  await mkdir(join(context.project, "nested"));

  const edited = await context.client.callTool({
    name: "edit",
    arguments: {
      workspace_id: workspaceId,
      path: "note.txt",
      edits: [{ old_text: "before", new_text: "after" }],
    },
  });
  assert.equal(edited.isError, undefined);
  assert.deepEqual(Object.keys(structuredContent(edited)), ["result"]);
  assert.equal(structuredContent(edited).result, "Edited note.txt.");
  assert.equal(await readFile(join(context.project, "note.txt"), "utf8"), "after\n");

  const shell = structuredContent(await context.client.callTool({
    name: "bash",
    arguments: {
      workspace_id: workspaceId,
      command: "pwd",
      working_directory: "nested",
    },
  }));
  assert.match(shell.result as string, /nested/i);
});

test("read rejects a symlink that leaves the workspace", async (t) => {
  const context = await fixture(t, { toolMode: "claude", uiEnabled: false });
  const outside = await mkdtemp(join(tmpdir(), "devspace-server-outside-test-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.txt"), "outside secret\n");

  const outsideLink = join(context.project, "outside-link");
  await symlink(outside, outsideLink, platform() === "win32" ? "junction" : "dir");
  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "symlink-read"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  const result = await context.client.callTool({
    name: "read",
    arguments: { workspace_id: workspaceId, path: "outside-link/secret.txt" },
  });
  assert.equal(result.isError, true);
});

test("write rejects a new file through a symlink that leaves the workspace", async (t) => {
  const context = await fixture(t, { toolMode: "claude", uiEnabled: false });
  const outside = await mkdtemp(join(tmpdir(), "devspace-server-outside-test-"));
  t.after(async () => rm(outside, { recursive: true, force: true }));

  const outsideLink = join(context.project, "outside-link");
  await symlink(outside, outsideLink, platform() === "win32" ? "junction" : "dir");
  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "symlink-write"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  const result = await context.client.callTool({
    name: "write",
    arguments: {
      workspace_id: workspaceId,
      path: "outside-link/new.txt",
      content: "escaped\n",
    },
  });
  assert.equal(result.isError, true);
  await assert.rejects(access(join(outside, "new.txt")));
});

test("UI metadata is limited to workspace and aggregate review", async (t) => {
  for (const uiEnabled of [true, false]) {
    await t.test(uiEnabled ? "enabled" : "disabled", async (nested) => {
      const context = await fixture(nested, { toolMode: "claude", uiEnabled });
      const tools = await context.client.listTools();
      const toolsWithUi = tools.tools
        .filter((tool) => Boolean((tool._meta as { ui?: unknown } | undefined)?.ui))
        .map((tool) => tool.name)
        .sort();

      assert.deepEqual(toolsWithUi, uiEnabled ? ["open_workspace", "show_changes"] : []);
    });
  }
});

test("open_workspace only reports review state when review is unavailable", async (t) => {
  const plain = await fixture(t);
  const gitWorkspace = await fixture(t, { git: true });

  const plainResult = structuredContent(await callOpen(plain.client, plain.project, "plain"));
  const gitResult = structuredContent(await callOpen(gitWorkspace.client, gitWorkspace.project, "git"));

  assert.equal(typeof plainResult.review_unavailable, "string");
  assert.equal("review" in plainResult, false);
  assert.equal("review_unavailable" in gitResult, false);
  assert.equal("review" in gitResult, false);
});

test("show_changes reviews an unborn repository through the MCP tool surface", async (t) => {
  const context = await fixture(t, { uiEnabled: false });
  await git(context.project, ["init"]);

  const opened = structuredContent(await callOpen(context.client, context.project, "unborn-review"));
  const workspaceId = opened.workspace_id;
  assert.equal(typeof workspaceId, "string");
  assert.equal(opened.review_unavailable, undefined);

  await writeFile(join(context.project, "created-after-open.txt"), "new file\n");
  const review = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });
  const card = responseCard(review);

  assert.deepEqual(card.files, [
    {
      path: "created-after-open.txt",
      type: "new",
      additions: 1,
      removals: 0,
    },
  ]);
  assert.match(
    ((card.payload as { patch?: string } | undefined)?.patch) ?? "",
    /new file/,
  );
  await assert.rejects(() => execFileAsync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    cwd: context.project,
  }));
});

test("show_changes keeps model output compact and preserves the rich review card", async (t) => {
  const context = await fixture(t, { git: true, uiEnabled: false });
  const opened = structuredContent(
    await callOpen(context.client, context.project, "review"),
  );
  const workspaceId = opened.workspace_id;
  assert.equal(typeof workspaceId, "string");

  await writeFile(join(context.project, "README.md"), "goodbye\n");
  const review = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });
  const structured = structuredContent(review);
  assert.equal((review._meta as Record<string, unknown> | undefined)?.tool, undefined);

  assert.equal(structured.workspace_id, workspaceId);
  assert.equal("workspaceId" in structured, false);
  assert.match(structured.review_ref as string, /^[0-9a-f]{40,64}$/);
  assert.equal("summary" in structured, false);
  assert.equal("files" in structured, false);
  assert.equal("patch" in structured, false);

  const card = responseCard(review);
  assert.deepEqual(card.summary, {
    files: 1,
    additions: 1,
    removals: 1,
  });
  assert.deepEqual(card.files, [
    {
      path: "README.md",
      type: "change",
      additions: 1,
      removals: 1,
    },
  ]);
  assert.match(
    ((card.payload as { patch?: string } | undefined)?.patch) ?? "",
    /-hello\n\+goodbye/,
  );

  const tools = await context.client.listTools();
  const outputProperties = tools.tools.find((tool) => tool.name === "show_changes")
    ?.outputSchema?.properties;
  assert.ok(outputProperties && "workspace_id" in outputProperties);
  assert.equal(outputProperties && "workspaceId" in outputProperties, false);
  assert.ok(outputProperties && "review_ref" in outputProperties);
  assert.equal(outputProperties && "summary" in outputProperties, false);
  assert.equal(outputProperties && "files" in outputProperties, false);
  assert.equal(outputProperties && "patch" in outputProperties, false);
  const inputProperties = tools.tools.find((tool) => tool.name === "show_changes")
    ?.inputSchema?.properties;
  assert.equal(inputProperties && "reviewRef" in inputProperties, false);
});

test("show_changes can reopen a historical review without advancing the checkpoint", async (t) => {
  const context = await fixture(t, { git: true });
  const workspaceId = structuredContent(
    await callOpen(context.client, context.project, "review-history"),
  ).workspace_id;
  assert.equal(typeof workspaceId, "string");

  await writeFile(join(context.project, "README.md"), "first\n");
  const first = structuredContent(await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  }));
  const reviewRef = first.review_ref;
  assert.equal(typeof reviewRef, "string");

  await writeFile(join(context.project, "README.md"), "second\n");
  const reopened = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
    _meta: { "devspace/reviewRef": reviewRef },
  } as Parameters<Client["callTool"]>[0]);
  assert.equal(structuredContent(reopened).review_ref, reviewRef);
  assert.match(
    (((responseCard(reopened).payload as { patch?: string } | undefined)?.patch) ?? ""),
    /\+first/,
  );

  const current = await context.client.callTool({
    name: "show_changes",
    arguments: { workspace_id: workspaceId },
  });
  assert.match(
    (((responseCard(current).payload as { patch?: string } | undefined)?.patch) ?? ""),
    /-first\n\+second/,
  );
});

test("open_workspace keeps lifecycle flags out of model output and preserves complete card metadata", async (t) => {
  const providerNote = "available";
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true, note: providerNote }],
  });
  const first = await callOpen(context.client, context.project, "chat-1");
  const repeated = await callOpen(context.client, context.project, "chat-1");
  assert.equal((first._meta as Record<string, unknown> | undefined)?.tool, undefined);
  assert.equal((repeated._meta as Record<string, unknown> | undefined)?.tool, undefined);

  const tools = await context.client.listTools();
  const openTool = tools.tools.find((tool) => tool.name === "open_workspace");
  const outputProperties = (openTool?.outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  assert.ok(outputProperties && "workspace_id" in outputProperties);
  assert.equal(outputProperties && "workspaceId" in outputProperties, false);
  assert.equal(outputProperties && "workspaceReused" in outputProperties, false);
  assert.equal(outputProperties && "includeBootstrapContext" in outputProperties, false);
  assert.equal(outputProperties && "skill_diagnostics" in outputProperties, false);
  assert.equal(outputProperties && "source_root" in outputProperties, false);
  assert.equal(outputProperties && "worktree" in outputProperties, false);
  assert.equal(outputProperties && "review" in outputProperties, false);
  assert.ok(outputProperties && "review_unavailable" in outputProperties);
  const providerSchema = outputProperties?.agent_providers as {
    items?: { properties?: Record<string, unknown> };
  } | undefined;
  assert.equal(providerSchema?.items?.properties && "note" in providerSchema.items.properties, false);

  const firstStructured = structuredContent(first);
  assert.equal(typeof firstStructured.workspace_id, "string");
  assert.equal("workspaceId" in firstStructured, false);
  assert.equal(firstStructured.workspace_id, structuredContent(repeated).workspace_id);
  assert.ok(Array.isArray(firstStructured.agents_files));
  assert.equal(firstStructured.available_agents_files, undefined);
  assert.ok(Array.isArray(firstStructured.skills));
  assert.ok(Array.isArray(firstStructured.agent_providers));
  assert.equal(
    (firstStructured.agent_providers as Array<Record<string, unknown>>)[0]?.id,
    "codex",
  );
  assert.equal(
    "note" in (firstStructured.agent_providers as Array<Record<string, unknown>>)[0]!,
    false,
  );
  assert.ok(Array.isArray(firstStructured.agents));
  assert.equal("skill_diagnostics" in firstStructured, false);
  assert.equal("workspaceReused" in firstStructured, false);
  assert.equal("includeBootstrapContext" in firstStructured, false);

  const repeatedStructured = structuredContent(repeated);
  assert.match(firstStructured.instruction as string, /workspace_id/);
  assert.match(repeatedStructured.instruction as string, /workspace_id/);
  assert.doesNotMatch(firstStructured.instruction as string, /workspaceId/);
  assert.doesNotMatch(repeatedStructured.instruction as string, /workspaceId/);
  assert.equal(repeatedStructured.agents_files, undefined);
  assert.equal(repeatedStructured.available_agents_files, undefined);
  assert.equal(repeatedStructured.skills, undefined);
  assert.equal(repeatedStructured.agent_providers, undefined);
  assert.equal(repeatedStructured.agents, undefined);
  assert.equal("skill_diagnostics" in repeatedStructured, false);
  assert.equal("workspaceReused" in repeatedStructured, false);
  assert.equal("includeBootstrapContext" in repeatedStructured, false);

  const card = responseCard(repeated);
  assert.equal(card.workspaceReused, true);
  assert.equal(card.includeBootstrapContext, false);
  assert.ok(Array.isArray(card.agentsFiles));
  assert.ok(Array.isArray(card.availableAgentsFiles));
  assert.ok(Array.isArray(card.skills));
  assert.ok(Array.isArray(card.agentProviders));
  assert.equal(
    (card.agentProviders as Array<Record<string, unknown>>)[0]?.note,
    providerNote,
  );
  assert.ok(Array.isArray(card.agents));
});

test("open_workspace bounds nested instructions and skills in text, structured output and cards", async (t) => {
  const context = await fixture(t);
  for (let index = 0; index < 61; index++) {
    const nested = join(context.project, `nested-${String(index).padStart(2, "0")}`);
    const skill = join(context.project, ".agents", "skills", `sample-${index}`);
    await mkdir(nested, { recursive: true });
    await mkdir(skill, { recursive: true });
    await writeFile(join(nested, "AGENTS.md"), "nested instructions\n");
    await writeFile(join(skill, "SKILL.md"), `---\nname: sample-${index}\ndescription: ${"description ".repeat(100)}\n---\nInstructions.\n`);
  }
  const result = await callOpen(context.client, context.project);
  const structured = structuredContent(result);
  const card = responseCard(result);
  assert.equal((structured.available_agents_files as unknown[]).length, 20);
  assert.equal((structured.skills as unknown[]).length, 20);
  assert.equal((card.availableAgentsFiles as unknown[]).length, 50);
  assert.equal((card.skills as unknown[]).length, 50);
  assert.match(structured.instruction as string, /41 more nested instruction files omitted/);
  assert.match(JSON.stringify(result.content), /\d+ more skills omitted/);
  assert.ok((structured.skills as Array<{ description: string }>).every((skill) => skill.description.length <= 80));
  assert.ok(JSON.stringify(result).length < 80000);
});

test("omitted skills remain discoverable without reopening a workspace", async (t) => {
  for (const [toolMode, experimentalSkillUris] of [
    ["claude", false],
    ["codex", true],
  ] as const) {
    await t.test(toolMode, async (t) => {
      const context = await fixture(t, {
        toolMode, experimentalSkillUris,
        localAgentProviders: [{ name: "codex", available: true }],
      });
      const names = Array.from({ length: 61 }, (_, i) => `dispatch-sample-${String(i).padStart(2, "0")}`);
      for (const name of names) {
        const dir = join(context.project, ".agents", "skills", name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: Host dispatch workflow\n---\nInstructions for ${name}.\n`);
      }
      const hidden = join(context.project, ".agents", "skills", "dispatch-hidden");
      await mkdir(hidden, { recursive: true });
      await writeFile(join(hidden, "SKILL.md"),
        "---\nname: dispatch-hidden\ndescription: Host dispatch workflow\ndisable-model-invocation: true\n---\nHidden.\n");
      const response = await callOpen(context.client, context.project, "discover-skills");
      const opened = structuredContent(response);
      assert.match(JSON.stringify(response.content), /list_skills/);
      const visible = opened.skills as Array<{ name: string; path: string }>;
      assert.equal(visible.length, 20);
      const omitted = names.find(name => !visible.some(skill => skill.name === name));
      assert.ok(omitted);
      assert.match(String(opened.instruction), /list_skills/);
      const managed = visible.find(skill => skill.name === "subagents");
      assert.ok(managed);
      assert.ok(managed.path);
      assert.ok(!String(opened.instruction).includes(managed.path));
      assert.doesNotMatch(String(opened.instruction), /delegation|authentication/i);

      const repeated = structuredContent(await callOpen(context.client, context.project, "discover-skills"));
      assert.equal(repeated.workspace_id, opened.workspace_id);
      assert.equal(repeated.skills, undefined);
      assert.match(String(repeated.instruction), /list_skills/);
      assert.ok(!String(repeated.instruction).includes(managed.path));
      assert.doesNotMatch(String(repeated.instruction), /delegation|authentication/i);

      const list = async (args: Record<string, unknown>) => {
        const response = await context.client.callTool({
          name: "list_skills",
          arguments: { workspace_id: opened.workspace_id, ...args },
        });
        assert.notEqual(response.isError, true, JSON.stringify(response.content));
        return structuredContent(response);
      };
      const found = await list({ query: omitted.toUpperCase() });
      const skill = (found.skills as Array<{ name: string; path: string }>).find(s => s.name === omitted);
      assert.ok(skill);
      assert.equal(skill.path.startsWith("skills://"), experimentalSkillUris);
      const read = await context.client.callTool({
        name: "read", arguments: { workspace_id: opened.workspace_id, path: skill.path },
      });
      assert.notEqual(read.isError, true);
      assert.match(JSON.stringify(read.content), new RegExp(`Instructions for ${omitted}`));

      const collected: string[] = [];
      let offset = 0;
      for (let page = 0; page < 4; page++) {
        const result = await list({ query: "Host dispatch workflow", offset, limit: 20 });
        assert.equal(result.total, names.length);
        collected.push(...(result.skills as Array<{ name: string }>).map(s => s.name));
        if (result.next_offset === undefined) break;
        assert.equal(result.next_offset, offset + 20);
        offset = result.next_offset as number;
      }
      assert.deepEqual(collected.sort(), names.sort());
      const empty = await list({ query: "dispatch-hidden" });
      assert.deepEqual(empty.skills, []);
      assert.equal(empty.total, 0);
      assert.equal(empty.next_offset, undefined);
      const pastEnd = await list({ query: "Host dispatch workflow", offset: 100 });
      assert.deepEqual(pastEnd.skills, []);
      assert.equal(pastEnd.next_offset, undefined);

      const unknown = await context.client.callTool({
        name: "list_skills", arguments: { workspace_id: "unknown-workspace" },
      });
      assert.equal(unknown.isError, true);
    });
  }
});

test("read accepts advertised home-relative skill paths without widening access", async (t) => {
  const context = await fixture(t, { homeScoped: true });
  const skillDir = join(context.project, "..", "agent", "skills", "home-skill-regression");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"),
    "---\nname: home-skill-regression\ndescription: Home path regression fixture\n---\nExpected skill content.\n");
  await writeFile(join(skillDir, "reference.md"), "Expected reference content.\n");
  await writeFile(join(skillDir, "..", "private.txt"), "Outside the discovered skill.\n");

  const opened = structuredContent(await callOpen(context.client, context.project));
  const found = structuredContent(await context.client.callTool({
    name: "list_skills",
    arguments: { workspace_id: opened.workspace_id, query: "home-skill-regression" },
  }));
  const skill = (found.skills as Array<{ name: string; path: string }>).find(s => s.name === "home-skill-regression");
  assert.ok(skill);
  assert.match(skill.path, /^~\//);
  const read = (path: string) => context.client.callTool({
    name: "read",
    arguments: { workspace_id: opened.workspace_id, path },
  });

  const main = await read(skill.path);
  assert.notEqual(main.isError, true, JSON.stringify(main.content));
  assert.match(JSON.stringify(main.content), /Expected skill content/);
  const resource = await read(skill.path.replace(/SKILL\.md$/, "reference.md"));
  assert.notEqual(resource.isError, true);
  assert.match(JSON.stringify(resource.content), /Expected reference content/);
  const denied = await read(skill.path.replace(/SKILL\.md$/, "../private.txt"));
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied.content), /outside allowed roots/);
});

test("disabled skills do not advertise discovery or delegation", async (t) => {
  const context = await fixture(t, { skillsEnabled: false });
  const opened = structuredContent(await callOpen(context.client, context.project));
  assert.equal(opened.skills, undefined);
  assert.doesNotMatch(String(opened.instruction), /list_skills|subagents/);
  const result = structuredContent(await context.client.callTool({
    name: "list_skills", arguments: { workspace_id: opened.workspace_id },
  }));
  assert.deepEqual(result, { skills: [], total: 0 });
});

test("open_workspace refreshes provider availability for each catalog", async (t) => {
  let available = false;
  const context = await fixture(t, {
    localAgentProviders: () => [{ name: "codex", available }],
  });

  const unavailable = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  assert.equal(unavailable.agent_providers, undefined);
  assert.equal(unavailable.agents, undefined);

  available = true;
  const usable = structuredContent(await callOpen(context.client, context.project, "chat-2"));
  assert.equal(
    (usable.agent_providers as Array<Record<string, unknown>>)[0]?.id,
    "codex",
  );
  assert.equal(
    (usable.agents as Array<Record<string, unknown>>)[0]?.name,
    "reviewer",
  );
});

test("open_workspace omits providers disabled by configuration", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [
      { name: "codex", available: true },
      { name: "claude", available: true },
    ],
    subagents: {
      enabled: true,
      instructions: "on-demand",
      providers: [
        { id: "codex", enabled: true },
        { id: "claude", enabled: false },
      ],
    },
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  assert.deepEqual(
    (opened.agent_providers as Array<Record<string, unknown>>).map((provider) => provider.id),
    ["codex"],
  );
});

test("open_workspace advertises subagent instructions on demand by default", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true }],
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  const skills = opened.skills as Array<Record<string, unknown>>;
  const subagents = skills.find((skill) => skill.name === "subagents");
  assert.ok(subagents);
  assert.match(String(subagents.path), /\/skills\/subagents\/SKILL\.md$/);
  assert.doesNotMatch(String(opened.instruction), /# DevSpace subagents/);
});

test("open_workspace advertises experimental skill URIs when enabled", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true }],
    experimentalSkillUris: true,
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  const skills = opened.skills as Array<Record<string, unknown>>;
  const subagents = skills.find((skill) => skill.name === "subagents");
  assert.ok(subagents);
  assert.equal(subagents.path, "skills://subagents");
  assert.doesNotMatch(String(opened.instruction), /# DevSpace subagents/);
});

test("experimental skill URIs work as shell command arguments", async (t) => {
  for (const toolMode of ["codex", "claude"] as const) {
    await t.test(toolMode, async (t) => {
      const context = await fixture(t, {
        toolMode,
        localAgentProviders: [{ name: "codex", available: true }],
        experimentalSkillUris: true,
      });
      const workspaceId = structuredContent(
        await callOpen(context.client, context.project, `skill-shell-${toolMode}`),
      ).workspace_id;
      assert.equal(typeof workspaceId, "string");

      const skillArgument = toolMode === "codex"
        ? "skills://subagents"
        : '"skills://subagents"';
      const command =
        `node -p "require('node:fs').readFileSync(process.argv[1],'utf8')" ${skillArgument}`;
      const result = structuredContent(await context.client.callTool({
        name: toolMode === "codex" ? "exec_command" : "bash",
        arguments: toolMode === "codex"
          ? { workspace_id: workspaceId, cmd: command }
          : { workspace_id: workspaceId, command },
      }));

      assert.match(String(result.output ?? result.result), /# DevSpace subagents/);

      const literalCommand = `node -p "process.argv[1]" "prefixskills://subagents"`;
      const literal = structuredContent(await context.client.callTool({
        name: toolMode === "codex" ? "exec_command" : "bash",
        arguments: toolMode === "codex"
          ? { workspace_id: workspaceId, cmd: literalCommand }
          : { workspace_id: workspaceId, command: literalCommand },
      }));
      assert.match(String(literal.output ?? literal.result), /prefixskills:\/\/subagents/);
    });
  }
});

test("open_workspace preloads subagent instructions when configured", async (t) => {
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true }],
    subagents: {
      enabled: true,
      instructions: "preload",
      providers: [{ id: "codex", enabled: true }],
    },
  });

  const opened = structuredContent(await callOpen(context.client, context.project, "chat-1"));
  const skills = (opened.skills ?? []) as Array<Record<string, unknown>>;
  assert.equal(skills.some((skill) => skill.name === "subagents"), false);
  assert.match(String(opened.instruction), /# DevSpace subagents/);
});

test("open_workspace scopes checkout reuse to OpenAI session metadata", async (t) => {
  const context = await fixture(t);
  const first = await callOpen(context.client, context.project, "chat-1");
  const repeated = await callOpen(context.client, context.project, "chat-1");
  const otherSession = await callOpen(context.client, context.project, "chat-2");
  const unscoped = await callOpen(context.client, context.project);

  assert.equal(structuredContent(repeated).workspace_id, structuredContent(first).workspace_id);
  assert.equal(structuredContent(repeated).agents_files, undefined);
  assert.notEqual(structuredContent(otherSession).workspace_id, structuredContent(first).workspace_id);
  assert.notEqual(structuredContent(unscoped).workspace_id, structuredContent(first).workspace_id);
  assert.ok(Array.isArray(structuredContent(otherSession).agents_files));
  assert.ok(Array.isArray(structuredContent(unscoped).agents_files));
});

test("HTTP endpoint serves modern MCP and stateless legacy clients", async (t) => {
  const { root, localBaseUrl, accessToken } = await httpServerFixture(
    t,
    "devspace-modern-http-test-",
  );
  const skillDir = join(root, ".agents", "skills", "http-discovery-test");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"),
    "---\nname: http-discovery-test\ndescription: HTTP discovery fixture\n---\nRead-only test skill.\n");

  const unauthenticated = await postModernMcp(
    localBaseUrl,
    undefined,
    "tools/list",
    {},
  );
  assert.equal(unauthenticated.status, 401, await unauthenticated.clone().text());

  const discovery = await postModernMcp(
    localBaseUrl,
    accessToken,
    "server/discover",
    {},
  );
  assert.equal(discovery.status, 200, await discovery.clone().text());
  const discoveryBody = await discovery.json() as {
    result?: { supportedVersions?: string[] };
  };
  assert.ok(discoveryBody.result?.supportedVersions?.includes("2026-07-28"));

  const listed = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/list",
    {},
  );
  assert.equal(listed.status, 200, await listed.clone().text());
  const listBody = await listed.json() as {
    result?: { tools?: Array<{ name?: string }> };
  };
  assert.ok(listBody.result?.tools?.some((tool) => tool.name === "open_workspace"));
  assert.ok(listBody.result?.tools?.some((tool) => tool.name === "list_skills"));

  const called = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "modern-http-test" },
    },
  );
  assert.equal(called.status, 200, await called.clone().text());
  const callBody = await called.json() as {
    result?: { structuredContent?: { workspace_id?: string; agents_files?: unknown[] } };
  };
  const workspaceId = callBody.result?.structuredContent?.workspace_id;
  assert.equal(typeof workspaceId, "string");

  const repeated = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "modern-http-test" },
    },
  );
  assert.equal(repeated.status, 200, await repeated.clone().text());
  const repeatedBody = await repeated.json() as {
    result?: { structuredContent?: { workspace_id?: string; agents_files?: unknown[] } };
  };
  assert.equal(repeatedBody.result?.structuredContent?.workspace_id, workspaceId);
  assert.equal(repeatedBody.result?.structuredContent?.agents_files, undefined);

  const discovered = await postModernMcp(
    localBaseUrl, accessToken, "tools/call",
    { name: "list_skills", arguments: { workspace_id: workspaceId, query: "http-discovery-test" } },
  );
  assert.equal(discovered.status, 200, await discovered.clone().text());
  const discoveredBody = await discovered.json() as {
    result?: { structuredContent?: { skills?: Array<{ name: string; path: string }>; total?: number } };
  };
  assert.equal(discoveredBody.result?.structuredContent?.total, 1);
  const skill = discoveredBody.result?.structuredContent?.skills?.[0];
  assert.equal(skill?.name, "http-discovery-test");
  const read = await postModernMcp(
    localBaseUrl, accessToken, "tools/call",
    { name: "read", arguments: { workspace_id: workspaceId, path: skill?.path } },
  );
  assert.equal(read.status, 200, await read.clone().text());
  assert.match(await read.text(), /Read-only test skill/);

  const legacy = await fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "legacy-initialize",
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "devspace-legacy-test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(legacy.status, 200, await legacy.clone().text());
  assert.equal(legacy.headers.get("mcp-session-id"), null);
  assert.match(await legacy.text(), /"protocolVersion"/);

  const legacyTools = await fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "legacy-tools-list",
      method: "tools/list",
      params: {},
    }),
  });
  assert.equal(legacyTools.status, 200, await legacyTools.clone().text());
  assert.equal(legacyTools.headers.get("mcp-session-id"), null);
  const legacyList = await legacyTools.text();
  assert.match(legacyList, /"open_workspace"/);
  assert.match(legacyList, /"list_skills"/);
});

test("server shutdown waits for an active MCP tool call", async (t) => {
  const { root, localBaseUrl, accessToken, running } = await httpServerFixture(
    t,
    "devspace-shutdown-test-",
  );
  const opened = await postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "open_workspace",
      arguments: { path: root },
      _meta: { "openai/session": "shutdown-test" },
    },
  );
  const openBody = await opened.json() as {
    result?: { structuredContent?: { workspace_id?: string } };
  };
  const workspaceId = openBody.result?.structuredContent?.workspace_id;
  assert.equal(typeof workspaceId, "string");

  const command = [
    "const fs=require('node:fs')",
    "fs.writeFileSync('started','')",
    "const timer=setInterval(()=>{if(fs.existsSync('release')) clearInterval(timer)},10)",
  ].join(";");
  const toolCall = postModernMcp(
    localBaseUrl,
    accessToken,
    "tools/call",
    {
      name: "exec_command",
      arguments: {
        workspace_id: workspaceId,
        cmd: `node -e \"${command}\"`,
        yield_time_ms: 12_000,
      },
    },
  );
  await waitForFile(join(root, "started"));

  let shutdownFinished = false;
  const shutdown = running.close().then(() => {
    shutdownFinished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shutdownFinished, false);

  await writeFile(join(root, "release"), "");
  await toolCall;
  await shutdown;
  assert.equal(shutdownFinished, true);
});

interface ServerFixture {
  client: Client;
  project: string;
}

function schemaPropertyPaths(
  schema: unknown,
  prefix = "",
): Array<{ key: string; path: string }> {
  if (!schema || typeof schema !== "object") return [];
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    anyOf?: unknown[];
    oneOf?: unknown[];
    allOf?: unknown[];
  };
  const paths = Object.entries(record.properties ?? {}).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return [{ key, path }, ...schemaPropertyPaths(child, path)];
  });
  if (record.items) paths.push(...schemaPropertyPaths(record.items, `${prefix}[]`));
  for (const variant of [record.anyOf, record.oneOf, record.allOf]) {
    for (const child of variant ?? []) {
      paths.push(...schemaPropertyPaths(child, prefix));
    }
  }
  return paths;
}

interface HttpServerFixture {
  root: string;
  localBaseUrl: string;
  accessToken: string;
  running: ReturnType<typeof createServer>;
}

async function httpServerFixture(
  t: TestContext,
  prefix: string,
): Promise<HttpServerFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const ownerToken = "test-owner-token-that-is-long-enough";
  const config = loadConfig(writeTestDevspaceConfig(join(root, ".config"), {
    server: {
      port: 1,
      publicBaseUrl: "https://example.test",
    },
    workspaces: {
      allowedRoots: [root],
      worktreeRoot: join(root, ".worktrees"),
    },
    storage: { stateDir: join(root, ".state") },
  }));
  const running = createServer(config, { incomingArtifactAdapters: [] });
  const httpServer = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => httpServer.once("listening", resolve));

  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => error ? reject(error) : resolve());
    });
    await running.close();
    await rm(root, { recursive: true, force: true });
  });

  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const localBaseUrl = `http://127.0.0.1:${address.port}`;
  const accessToken = await issueTestAccessToken(
    localBaseUrl,
    config.publicBaseUrl,
    ownerToken,
  );
  return { root, localBaseUrl, accessToken, running };
}

async function fixture(
  t: TestContext,
  options: {
    git?: boolean;
    localAgentProviders?: LocalAgentProviderAvailability[] | (() => LocalAgentProviderAvailability[]);
    subagents?: SubagentsConfig;
    toolMode?: ToolMode;
    uiEnabled?: boolean;
    experimentalSkillUris?: boolean;
    skillsEnabled?: boolean;
    homeScoped?: boolean;
  } = {},
): Promise<ServerFixture> {
  const root = await mkdtemp(join(options.homeScoped ? homedir() : tmpdir(), "devspace-server-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const stateDir = join(root, ".state");

  await mkdir(join(project, ".devspace", "agents"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "AGENTS.md"), "global instructions\n");
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  await writeFile(join(project, ".devspace", "agents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Reviews project changes.",
    "provider: codex",
    "---",
    "Review changes.",
  ].join("\n"));

  if (options.git) {
    await writeFile(join(project, "README.md"), "hello\n");
    await git(project, ["init"]);
    await git(project, ["config", "user.email", "devspace@example.com"]);
    await git(project, ["config", "user.name", "DevSpace Test"]);
    await git(project, ["add", "."]);
    await git(project, ["commit", "-m", "Initial commit"]);
  }

  const initialProviderAvailability = typeof options.localAgentProviders === "function"
    ? options.localAgentProviders()
    : options.localAgentProviders ?? [];
  const configEnv = writeTestDevspaceConfig(join(root, ".config"), {
    server: { port: 1 },
    workspaces: { allowedRoots: [root], worktreeRoot: join(root, ".worktrees") },
    skills: { agentDir, enabled: options.skillsEnabled ?? true },
    subagents: {
      enabled: options.localAgentProviders !== undefined,
      instructions: "on-demand",
      providers: [],
    },
  });
  const loadedConfig = loadConfig({
    ...configEnv,
    ...(options.experimentalSkillUris
      ? { DEVSPACE_EXPERIMENTAL_SKILL_URIS: "1" }
      : {}),
  });
  const modeConfig: ServerConfig = {
    ...loadedConfig,
    toolMode: options.toolMode ?? loadedConfig.toolMode,
    uiEnabled: options.uiEnabled ?? loadedConfig.uiEnabled,
  };
  const config: ServerConfig = options.localAgentProviders
    ? {
        ...modeConfig,
        subagents: options.subagents ?? {
          enabled: true,
          instructions: "on-demand",
          providers: initialProviderAvailability.map((provider) => ({
            id: provider.name,
            enabled: true,
          })),
        },
      }
    : modeConfig;
  const resolveProviderAvailability: () => LocalAgentProviderAvailability[] =
    typeof options.localAgentProviders === "function"
      ? options.localAgentProviders
      : () => initialProviderAvailability;
  const resolveLocalAgentProviders = () => buildLocalAgentProviderStatuses(
    config.subagents,
    resolveProviderAvailability(),
  );
  const store = new SqliteWorkspaceStore(stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const server = createMcpServer(
    config,
    workspaces,
    createReviewCheckpointManager(),
    new ProcessSessionManager(),
    resolveLocalAgentProviders,
    [],
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "devspace-test-client", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close();
    await server.close();
    store.close();
  };

  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  return { client, project };
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.fail(`Timed out waiting for ${path}`);
}

async function issueTestAccessToken(
  localBaseUrl: string,
  publicBaseUrl: string,
  ownerToken: string,
): Promise<string> {
  const redirectUri = "http://127.0.0.1/callback";
  const resource = new URL("/mcp", publicBaseUrl).href;
  const verifier = "devspace-modern-protocol-test-verifier-0123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const registration = await fetch(`${localBaseUrl}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "DevSpace modern protocol test",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(registration.status, 201, await registration.clone().text());
  const client = await registration.json() as { client_id?: string };
  assert.ok(client.client_id);

  const approval = await fetch(`${localBaseUrl}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "devspace",
      resource,
      state: "modern-test",
      owner_token: ownerToken,
    }),
    redirect: "manual",
  });
  assert.equal(approval.status, 302, await approval.clone().text());
  const location = approval.headers.get("location");
  assert.ok(location);
  const code = new URL(location).searchParams.get("code");
  assert.ok(code);

  const exchange = await fetch(`${localBaseUrl}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource,
    }),
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  const tokens = await exchange.json() as { access_token?: string };
  assert.ok(tokens.access_token);
  return tokens.access_token;
}

function postModernMcp(
  localBaseUrl: string,
  accessToken: string | undefined,
  method: string,
  params: Record<string, unknown>,
): Promise<Response> {
  const mcpName = typeof params.name === "string"
    ? params.name
    : typeof params.uri === "string"
      ? params.uri
      : undefined;
  return fetch(`${localBaseUrl}/mcp`, {
    method: "POST",
    headers: {
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": "2026-07-28",
      ...(mcpName ? { "mcp-name": mcpName } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `modern-${method}`,
      method,
      params: {
        ...params,
        _meta: {
          ...recordValue(params._meta),
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "devspace-modern-http-test",
            version: "1.0.0",
          },
        },
      },
    }),
  });
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function callOpen(
  client: Client,
  path: string,
  conversationScopeId?: string,
): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  const params = {
    name: "open_workspace",
    arguments: { path },
    ...(conversationScopeId
      ? { _meta: { "openai/session": conversationScopeId } }
      : {}),
  } as Parameters<Client["callTool"]>[0];
  return client.callTool(params);
}

function structuredContent(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

function responseCard(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const metadata = result._meta;
  assert.ok(metadata && typeof metadata === "object");
  const card = (metadata as Record<string, unknown>).card;
  assert.ok(card && typeof card === "object");
  return card as Record<string, unknown>;
}
