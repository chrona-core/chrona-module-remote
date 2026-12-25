import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createProviderChannel } from "../../Chrona/packages/kernel/src/agent/provider-channel";
import { startLocalProvider } from "../../Chrona/packages/kernel/src/execution/local-runtime";
import { createRuns } from "../../Chrona/packages/kernel/src/execution/runs";
import { callSync, kernelOrigin } from "../../Chrona/packages/kernel/src/modules/module-calls";
import { moduleSupervisor } from "../../Chrona/packages/kernel/src/modules/module-supervisor";
import { installPackaged, startRemoteChatFixture, token, until } from "./chat.fixture";

const viewports = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }] as const;

async function expectNoHorizontalOverflow(page: Page) {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), {
      message: `No horizontal overflow at ${viewport.width}×${viewport.height}`,
    }).toBe(true);
  }
}

test("[REMOTE-004] [REMOTE-012] registered Chat uses a remote project and preserves the draft through provider reconnect", async ({ page, context }) => {
  await context.route(/^https?:\/\//, route => {
    const url = new URL(route.request().url());
    return url.protocol === "http:" && url.hostname === "127.0.0.1" ? route.continue() : route.abort("blockedbyclient");
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem("chrona.web.language")) localStorage.setItem("chrona.web.language", "en");
  });
  await using fixture = await startRemoteChatFixture();
  const { ports, workspaceId, remote, http, projectPath } = fixture;
  const web = await installPackaged(ports, workspaceId, join(import.meta.dir, "../../release/web"));
  const chat = await installPackaged(ports, workspaceId, join(import.meta.dir, "../../release/chat"));
  const configuration = join(ports.dataDir, "platform", "data", web.id);
  const apiKey = "remote-browser-fixture-key";
  const password = "remote-fixture-password";
  await mkdir(configuration, { recursive: true });
  await Bun.write(join(configuration, "web-host.json"), JSON.stringify({ apiKey }));
  const supervisor = moduleSupervisor(ports);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const listener = await supervisor.listener(url.pathname.startsWith("/api/web/") ? "/api/web" : "/");
    if (!listener) return new Response("Web listener unavailable", { status: 503 });
    const headers = new Headers(request.headers);
    headers.set("x-chrona-module-token", listener.token);
    return fetch(`${listener.endpoint}${url.pathname}${url.search}`, { method: request.method, headers, body: request.body, signal: request.signal });
  } });
  try {
    await supervisor.reconcile();
    const ownerHeaders = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const ownerFetch = (path: string, body?: object) => fetch(new URL(path, server.url), {
      headers: ownerHeaders,
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    await expect.poll(async () => {
      const response = await ownerFetch("/api/web/pages");
      expect(response.status).toBe(200);
      return await response.json();
    }).toContainEqual(expect.objectContaining({ module: "chat", id: "main" }));
    expect((await ownerFetch("/api/web/auth/setup", { password })).status).toBe(200);
    await page.goto(server.url.href);
    expect(await page.evaluate(async password => (await fetch("/api/web/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }) })).status, password)).toBe(200);

    await page.goto(new URL(`/modules/${remote.id}?tab=settings`, server.url).href);
    const main = page.getByRole("main");
    const dialog = page.getByRole("dialog");
    const slugInput = dialog.locator('input[name="slug"]');
    const hostNameInput = dialog.locator('input[name="name"]');
    const settingsSave = dialog.getByRole("button", { name: "Save", exact: true });
    const host = (name: string) => main.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    for (const [slug, endpoint] of [["online", http.url.origin], ["offline", "http://127.0.0.1:1"]]) {
      await main.getByRole("button", { name: "Add remote host", exact: true }).click();
      await slugInput.fill(slug);
      await hostNameInput.fill(slug);
      await dialog.locator('input[name="endpoint"]').fill(endpoint);
      await dialog.locator('input[name="enabled"]').check();
      await dialog.locator("[data-settings-credential]").fill(token);
      await settingsSave.click();
      await expect(host(slug)).toContainText(endpoint);
    }
    await host("online").getByRole("button", { name: "Test connection", exact: true }).click();
    await expect(main.getByRole("status").filter({ hasText: "连接成功" })).toBeVisible();
    await host("online").getByRole("button", { name: "Edit", exact: true }).click();
    await expect(slugInput).toBeDisabled();
    await hostNameInput.fill("fixture-online");
    await settingsSave.click();
    await expect(host("fixture-online")).toBeVisible();
    expect((await ownerFetch(`/api/web/modules/${remote.id}/settings`, { action: "upsert-item", collection: "hosts",
      base: (await (await ownerFetch(`/api/web/modules/${remote.id}/settings`)).json()).base,
      item: { slug: "extra", name: "Extra host", endpoint: "http://127.0.0.1:2", enabled: false } })).ok).toBe(true);
    expect((await ownerFetch("/api/web/secrets/remote_provider_tokens", { value: { extra: token } })).ok).toBe(true);
    await page.reload();
    await expect(host("Extra host")).toBeVisible();
    await host("Extra host").getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("alertdialog").locator('button[data-variant="danger"]').click();
    await expect(host("Extra host")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    await page.goto(new URL("/p/chat/main", server.url).href);
    const model = page.locator(".chat-model-button");
    await model.click();
    const availableModel = dialog.getByRole("button", { name: /Fixture model Default Reasoning/ });
    await expect(availableModel).toBeVisible();
    await expect(dialog.getByRole("button", { name: /offline · Pi · Offline/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await availableModel.click();
    await expect(model).toContainText("Fixture");

    await page.getByRole("button", { name: "Choose working directory", exact: true }).click();
    await dialog.getByRole("button", { name: "Enter a path", exact: true }).click();
    await dialog.getByRole("textbox", { name: "Directory path", exact: true }).fill(projectPath);
    await dialog.getByRole("button", { name: "Go", exact: true }).click();
    await expect(dialog.locator(".ui-picker-target")).toHaveText(projectPath);
    await expect(dialog.getByRole("navigation", { name: "Directory path" }).locator('[aria-current="location"]')).toHaveAttribute("title", projectPath);
    await dialog.getByRole("button", { name: `Select “${basename(projectPath)}”`, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Choose working directory", exact: true })).toContainText(basename(projectPath));
    const composer = page.locator(".chat-composer textarea");
    const send = page.getByRole("button", { name: "Send", exact: true });
    await composer.fill("browser remote project");
    await send.click();
    const workspace = page.locator(".chat-header .chat-workspace");
    const actions = page.getByRole("button", { name: "Conversation actions", exact: true });
    const saveProject = page.getByRole("menuitem", { name: "Save as project", exact: true });
    await expect(workspace).toContainText(basename(projectPath));
    const admitted = await until(() => ports.db.run.findFirst({ where: { prompt: { startsWith: "browser remote project" } }, include: { agentProvider: true } }), run => !!run);
    expect(admitted?.cwd).not.toBe(projectPath);
    expect(admitted?.agentProvider?.providerOptions).toMatchObject({ remoteCwd: projectPath });
    const runs = createRuns(ports, workspaceId);
    const claimed = await runs.claimNext("foreground");
    if (!claimed || claimed.id !== admitted?.id) throw new Error("Project run was not claimed");
    const channel = createProviderChannel(ports, claimed);
    try {
      const handle = await startLocalProvider(ports, workspaceId, { runId: claimed.id, token: claimed.token, lane: "foreground", cwd: claimed.cwd,
        sessionDir: join(ports.dataDir, "sessions", claimed.sessionId!, ".chrona", "sessions"), sessionId: null,
        prompt: claimed.prompt, systemPrompt: "Fixture", resources: "configured", deadline: claimed.deadlineAt, events: channel.events });
      await runs.finish(claimed.id, await handle.done, { stopEvidence: "provider_exited" });
    } finally { await channel.close(); }

    const reply = page.getByText("project reply", { exact: true });
    await page.reload();
    await expect(reply).toBeVisible();
    await page.setViewportSize(viewports[2]);
    await actions.click();
    await expect(saveProject).toBeVisible();
    await saveProject.click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await actions.click();
    await expect(page.getByRole('menuitem', { name: 'Conversation settings' })).toBeVisible();
    await expect(saveProject).toHaveCount(0);
    await page.keyboard.press('Escape');
    fixture.setOnline(false);
    await page.reload();
    const offline = page.getByText("is offline", { exact: false });
    await expect(offline).toBeVisible();
    await composer.fill("draft while offline");
    await expect(send).toBeDisabled();
    await expect(reply).toBeVisible();
    const conversationId = new URL(page.url()).searchParams.get("conversation");
    const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
    const mirrored = (await callSync(ports, owner, { moduleId: chat.id, tool: "transcript-page" }, { id: conversationId, runId: claimed.id })).output as { json: string };
    expect(JSON.parse(mirrored.json)).toMatchObject({ status: "available", items: [{ text: "project reply" }] });
    fixture.setOnline(true);
    await page.getByRole("button", { name: "Retry connection", exact: true }).click();
    await expect(offline).toHaveCount(0);
    await expect(composer).toHaveValue("draft while offline");
    await expect(send).toBeEnabled();

    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      for (const language of ["en", "zh-CN"]) {
        for (const theme of ["light", "dark"]) {
          await page.evaluate(({ language, theme }) => { localStorage.setItem("chrona.web.language", language); localStorage.setItem("chrona.theme", theme); }, { language, theme });
          await page.reload();
          await expect(workspace).toBeAttached();
          await expect(page.locator("html")).toHaveAttribute("lang", language);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), {
            message: `No page overflow at ${viewport.width}×${viewport.height} in ${language} (${theme})`,
          }).toBe(true);
        }
      }
    }
  } finally { await server.stop(true); }
});
