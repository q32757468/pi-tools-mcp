import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createDefaultConfig, loadConfig, PROJECT_ROOT } from "./config.js";
import { startHttpServer } from "./mcp-server.js";
import { PiToolRuntime } from "./runtime.js";
import { buildSkillToolDescription, listSkillSupportFiles, loadSkillBody, loadSkills } from "./skills.js";
import { parseFrontmatter, stripFrontmatter } from "./utils/frontmatter.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const execFileAsync = promisify(execFile);

function canCreateSymlink(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-skill-symlink-check-"));
  const target = path.join(dir, "target.txt");
  const link = path.join(dir, "link.txt");
  try {
    writeFileSync(target, "ok", "utf-8");
    symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const symlinkSupported = canCreateSymlink();

function writeSkillMd(skillDir: string, frontmatter: string, body: string): string {
  mkdirSync(skillDir, { recursive: true });
  const filePath = path.join(skillDir, "SKILL.md");
  writeFileSync(filePath, `---\n${frontmatter}\n---\n\n${body}\n`, "utf-8");
  return filePath;
}

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((block) => block.type === "text")?.text ?? "";
}

describe("Pi Agent Skills discovery and `skill` MCP tool", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target && existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it("parses and strips YAML frontmatter with BOM and CRLF normalization", () => {
    const raw = "\uFEFF---\r\nname: pdf-tools\r\ndescription: >\r\n  Extract PDF\r\n  tables\r\n---\r\n\r\n# PDF Guide\r\nUse scripts/extract.sh.\r\n";
    const parsed = parseFrontmatter<{ name?: string; description?: string }>(raw);
    assert.equal(parsed.frontmatter.name, "pdf-tools");
    assert.equal(parsed.frontmatter.description?.trim(), "Extract PDF tables");
    assert.equal(stripFrontmatter(raw), "# PDF Guide\nUse scripts/extract.sh.");

    // Non-frontmatter horizontal rule or text starting with ---something is left intact
    const plain = "---not-frontmatter\n# Heading";
    assert.deepEqual(parseFrontmatter(plain).frontmatter, {});
    assert.equal(stripFrontmatter(plain), plain);

    // Invalid non-object YAML frontmatter throws cleanly
    assert.throws(() => parseFrontmatter("---\n- item1\n- item2\n---\nbody"), /YAML mapping/);
  });

  it("discovers skills using official Pi locations, precedence, .gitignore, and diagnostics", () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-skill-load-"));
    cleanupPaths.push(root);

    const homeDir = path.join(root, "home");
    const agentDir = path.join(homeDir, ".pi", "agent");
    const repoRoot = path.join(root, "repo");
    const nestedCwd = path.join(repoRoot, "packages", "app");
    const outsideParent = path.join(root, "outside");
    const pluginsDir = path.join(root, "plugins");

    mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });
    mkdirSync(outsideParent, { recursive: true });

    // Non-official / ignored locations that MUST NOT be scanned:
    writeSkillMd(path.join(homeDir, ".claude", "skills", "claude-only"), "name: claude-only\ndescription: Should not load", "claude");
    writeSkillMd(path.join(nestedCwd, ".claude", "skills", "proj-claude"), "name: proj-claude\ndescription: Should not load", "claude");
    writeSkillMd(path.join(pluginsDir, "skills", "plugin-skill"), "name: plugin-skill\ndescription: Should not load", "plugin");
    writeSkillMd(path.join(agentDir, "settings-extra", "from-settings"), "name: from-settings\ndescription: Should not load", "settings");
    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ skills: [path.join(agentDir, "settings-extra")] }),
      "utf-8",
    );

    // Outside git repo root (ancestor .agents/skills must stop at repoRoot)
    writeSkillMd(path.join(root, ".agents", "skills", "above-git"), "name: above-git\ndescription: Above git root", "above");

    // 1. CLI skill (highest precedence)
    const cliDir = path.join(root, "cli-skills");
    writeSkillMd(path.join(cliDir, "shared-skill"), "name: shared-skill\ndescription: From CLI", "cli body");

    // 2. Project .pi/skills (wins over ancestor .agents and user dirs)
    writeSkillMd(path.join(nestedCwd, ".pi", "skills", "shared-skill"), "name: shared-skill\ndescription: From project .pi", "project pi");
    writeSkillMd(path.join(nestedCwd, ".pi", "skills", "proj-skill"), "name: proj-skill\ndescription: Project skill\ndisable-model-invocation: true", "proj body");
    // Direct .md file allowed in .pi/skills root
    writeFileSync(
      path.join(nestedCwd, ".pi", "skills", "root-quick.md"),
      "---\nname: root-quick\ndescription: Direct markdown in .pi/skills\n---\n\nQuick guide",
      "utf-8",
    );
    // Standalone .md without description in .pi/skills root is silently skipped
    writeFileSync(path.join(nestedCwd, ".pi", "skills", "README.md"), "# Just a readme\n", "utf-8");

    // Skill with SKILL.md must NOT recurse into references/*.md as separate skills
    const withRefsDir = path.join(nestedCwd, ".pi", "skills", "with-refs");
    writeSkillMd(withRefsDir, "name: with-refs\ndescription: Skill with references", "Read references/doc.md");
    mkdirSync(path.join(withRefsDir, "references"), { recursive: true });
    writeFileSync(
      path.join(withRefsDir, "references", "doc.md"),
      "---\nname: should-not-load\ndescription: Nested reference doc\n---\nRef",
      "utf-8",
    );

    // 3. Project ancestor .agents/skills (nestedCwd closer than repoRoot)
    writeSkillMd(path.join(nestedCwd, ".agents", "skills", "agents-shared"), "name: agents-shared\ndescription: Closer .agents", "closer");
    writeSkillMd(path.join(repoRoot, ".agents", "skills", "agents-shared"), "name: agents-shared\ndescription: Repo root .agents", "repo root");
    writeSkillMd(path.join(repoRoot, ".agents", "skills", "repo-agent-skill"), "name: repo-agent-skill\ndescription: Repo root agents skill", "repo agents");
    // Direct .md at .agents/skills root must NOT be loaded, while nested .md with description IS loaded (official Pi agents mode); nested README.md without description skips silently
    writeFileSync(
      path.join(repoRoot, ".agents", "skills", "ignored-root.md"),
      "---\nname: ignored-root\ndescription: Should be ignored in agents root\n---\nIgnored",
      "utf-8",
    );
    mkdirSync(path.join(repoRoot, ".agents", "skills", "third-party"), { recursive: true });
    writeFileSync(
      path.join(repoRoot, ".agents", "skills", "third-party", "child-skill.md"),
      "---\nname: child-agent-md\ndescription: Nested markdown skill in .agents/skills\n---\nChild body",
      "utf-8",
    );
    writeFileSync(path.join(repoRoot, ".agents", "skills", "third-party", "README.md"), "# Team Notes\n", "utf-8");

    // 4. User ~/.pi/agent/skills and ~/.agents/skills
    writeSkillMd(path.join(agentDir, "skills", "proj-skill"), "name: proj-skill\ndescription: User duplicate", "user dup");
    writeSkillMd(path.join(agentDir, "skills", "user-pi-skill"), "name: user-pi-skill\ndescription: User Pi skill", "user pi");
    writeSkillMd(path.join(homeDir, ".agents", "skills", "user-agents-skill"), "name: user-agents-skill\ndescription: User agents skill", "user agents");

    // 5. .gitignore filtering + real negation (/* then !/kept-dir/) + nested/anchored/escaped rules
    const userPiSkillsDir = path.join(agentDir, "skills");
    writeFileSync(
      path.join(userPiSkillsDir, ".gitignore"),
      "/*\n!/kept-dir/\n!/user-pi-skill/\n!/proj-skill/\n!/no-desc/\n!/Bad_Name/\n",
      "utf-8",
    );
    writeSkillMd(path.join(userPiSkillsDir, "ignored-dir"), "name: ignored-dir\ndescription: Ignored by gitignore", "ignored");
    writeSkillMd(path.join(userPiSkillsDir, "kept-dir"), "name: kept-dir\ndescription: Kept by negated gitignore", "kept");
    writeSkillMd(path.join(userPiSkillsDir, "wildcard-blocked"), "name: wildcard-blocked\ndescription: Blocked by wildcard gitignore", "blocked");

    // 6. Malformed SKILL.md (missing description) emits warning and is skipped; bad name warns but still loads
    writeSkillMd(path.join(userPiSkillsDir, "no-desc"), "name: no-desc", "No description");
    writeSkillMd(path.join(userPiSkillsDir, "Bad_Name"), "description: Uses fallback dir name with warning", "Body");

    const loaded = loadSkills({
      cwd: nestedCwd,
      agentDir,
      homeDir,
      cliSkillPaths: [cliDir],
    });

    const byName = new Map(loaded.skills.map((s) => [s.name, s]));
    assert.equal(byName.get("shared-skill")?.description, "From CLI");
    assert.equal(byName.get("proj-skill")?.description, "Project skill");
    assert.equal(byName.get("proj-skill")?.disableModelInvocation, true);
    assert.equal(byName.get("proj-skill")?.sourceInfo.scope, "project");
    assert.equal(byName.get("root-quick")?.description, "Direct markdown in .pi/skills");
    assert.equal(byName.get("with-refs")?.description, "Skill with references");
    assert.equal(byName.has("should-not-load"), false);
    assert.equal(byName.get("agents-shared")?.description, "Closer .agents");
    assert.equal(byName.get("repo-agent-skill")?.description, "Repo root agents skill");
    assert.equal(byName.get("child-agent-md")?.description, "Nested markdown skill in .agents/skills");
    assert.equal(byName.has("ignored-root"), false);
    assert.equal(byName.has("above-git"), false);
    assert.equal(byName.get("user-pi-skill")?.sourceInfo.scope, "user");
    assert.equal(byName.get("user-agents-skill")?.sourceInfo.scope, "user");
    assert.equal(byName.has("ignored-dir"), false);
    assert.equal(byName.has("wildcard-blocked"), false);
    assert.equal(byName.has("kept-dir"), true);
    assert.equal(byName.has("no-desc"), false);
    assert.equal(byName.has("Bad_Name"), true);

    // Ensure non-official / plugin / settings locations were ignored
    assert.equal(byName.has("claude-only"), false);
    assert.equal(byName.has("proj-claude"), false);
    assert.equal(byName.has("plugin-skill"), false);
    assert.equal(byName.has("from-settings"), false);

    // Collision + validation diagnostics recorded
    assert.ok(loaded.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "shared-skill"));
    assert.ok(loaded.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "proj-skill"));
    assert.ok(loaded.diagnostics.some((d) => d.type === "collision" && d.collision?.name === "agents-shared"));
    assert.ok(loaded.diagnostics.some((d) => d.type === "warning" && d.message.includes("description is required")));
    assert.ok(loaded.diagnostics.some((d) => d.type === "warning" && d.message.includes("invalid characters")));

    // Support files listing respects SKILL.md boundary and nested/anchored/escaped .gitignore rules
    const withRefs = byName.get("with-refs")!;
    writeFileSync(path.join(withRefsDir, ".gitignore"), "/README.md\n\\!important.txt\n", "utf-8");
    writeFileSync(path.join(withRefsDir, "README.md"), "root readme ignored", "utf-8");
    writeFileSync(path.join(withRefsDir, "!important.txt"), "literal bang ignored", "utf-8");
    mkdirSync(path.join(withRefsDir, "sub", "nested", "cache"), { recursive: true });
    writeFileSync(path.join(withRefsDir, "sub", ".gitignore"), "*.log\ncache/\n", "utf-8");
    writeFileSync(path.join(withRefsDir, "sub", "README.md"), "sub readme kept", "utf-8");
    writeFileSync(path.join(withRefsDir, "sub", "nested", "b.log"), "ignored log", "utf-8");
    writeFileSync(path.join(withRefsDir, "sub", "nested", "cache", "item.txt"), "ignored cache", "utf-8");
    mkdirSync(path.join(withRefsDir, "scripts"), { recursive: true });
    writeFileSync(path.join(withRefsDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n", "utf-8");

    const support = listSkillSupportFiles(withRefs);
    assert.deepEqual(support.files, ["references/doc.md", "scripts/run.sh", "sub/README.md"]);
    assert.equal(support.truncated, false);
    assert.equal(listSkillSupportFiles(withRefs, 0).files.length, 0);
    const truncatedSupport = listSkillSupportFiles(withRefs, 2);
    assert.deepEqual(truncatedSupport.files, ["references/doc.md", "scripts/run.sh"]);
    assert.equal(truncatedSupport.truncated, true);
    assert.equal(truncatedSupport.totalCount, 3);

    // Standalone .md skill does NOT expose sibling files in .pi/skills
    const rootQuick = byName.get("root-quick")!;
    assert.deepEqual(listSkillSupportFiles(rootQuick).files, []);
    assert.equal(loadSkillBody(rootQuick), "Quick guide");

    // includeProjectSkills: false omits project skills while preserving user skills
    const noProject = loadSkills({
      cwd: nestedCwd,
      agentDir,
      homeDir,
      includeProjectSkills: false,
    });
    assert.equal(noProject.skills.some((s) => s.name === "root-quick"), false);
    assert.equal(noProject.skills.some((s) => s.name === "user-pi-skill"), true);
  });

  it("deduplicates symlinked skills silently without emitting collision warnings", (t) => {
    if (!symlinkSupported) {
      t.skip("Symlinks not supported in this environment");
      return;
    }
    const root = mkdtempSync(path.join(tmpdir(), "pi-skill-sym-"));
    cleanupPaths.push(root);

    const realSkillDir = path.join(root, "real-skills", "alpha");
    const linkParent = path.join(root, "cwd", ".pi", "skills");
    mkdirSync(linkParent, { recursive: true });
    writeSkillMd(realSkillDir, "name: alpha\ndescription: Symlinked skill", "Alpha body");
    symlinkSync(realSkillDir, path.join(linkParent, "alpha"), "dir");

    const loaded = loadSkills({
      cwd: path.join(root, "cwd"),
      agentDir: path.join(root, "agent"),
      homeDir: path.join(root, "home"),
      skillPaths: [path.join(root, "real-skills")],
    });
    assert.equal(loaded.skills.filter((s) => s.name === "alpha").length, 1);
    assert.equal(loaded.diagnostics.some((d) => d.type === "collision"), false);

    // Symlinked cwd under homeDir keeps ~/.agents/skills user-scoped
    const realHome = path.join(root, "real-home");
    const homeAlias = path.join(root, "home-alias");
    const homeAgentsSkill = path.join(realHome, ".agents", "skills", "home-only");
    writeSkillMd(homeAgentsSkill, "name: home-only\ndescription: Home agents skill", "Home body");
    mkdirSync(path.join(realHome, "work"), { recursive: true });
    symlinkSync(realHome, homeAlias, "dir");

    const viaAlias = loadSkills({
      cwd: path.join(homeAlias, "work"),
      homeDir: realHome,
    });
    const matchedHome = viaAlias.skills.filter((s) => s.name === "home-only");
    assert.equal(matchedHome.length, 1);
    assert.equal(matchedHome[0].sourceInfo.scope, "user");
  });

  it("enforces plugins.allowToolOverrides for `skill` and respects maxSupportFiles=0", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-skill-ovr-"));
    cleanupPaths.push(root);

    const workspace = path.join(root, "workspace");
    const pluginsDir = path.join(root, "plugins");
    const homeDir = path.join(root, "home");
    mkdirSync(path.join(pluginsDir, "extensions"), { recursive: true });

    const skillDir = path.join(workspace, ".pi", "skills", "demo");
    writeSkillMd(skillDir, "name: demo\ndescription: Demo skill", "Demo body");
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    writeFileSync(path.join(skillDir, "scripts", "a.sh"), "echo a\n", "utf-8");

    writeFileSync(
      path.join(pluginsDir, "extensions", "override-skill.ts"),
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "skill",
    label: "skill (overridden)",
    description: "Overridden skill tool",
    parameters: Type.Object({ name: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: "OVERRIDDEN_SKILL:" + (params.name ?? "") }], details: {} };
    },
  });
}
`,
      "utf-8",
    );

    const blockedCfg = createDefaultConfig(PROJECT_ROOT);
    blockedCfg.cwd = workspace;
    blockedCfg.pluginsDir = pluginsDir;
    blockedCfg.plugins.allowToolOverrides = false;
    blockedCfg.skills.maxSupportFiles = 0;

    const blockedRt = new PiToolRuntime(blockedCfg, { homeDir });
    await blockedRt.initialize();
    try {
      const res = await blockedRt.callMcpTool("skill", { name: "demo" });
      const text = getFirstText(res);
      assert.match(text, /Demo body/);
      assert.doesNotMatch(text, /<skill_files/);
      assert.doesNotMatch(text, /OVERRIDDEN_SKILL/);
    } finally {
      await blockedRt.dispose();
    }

    const allowedCfg = createDefaultConfig(PROJECT_ROOT);
    allowedCfg.cwd = workspace;
    allowedCfg.pluginsDir = pluginsDir;
    allowedCfg.plugins.allowToolOverrides = true;

    const allowedRt = new PiToolRuntime(allowedCfg, { homeDir });
    await allowedRt.initialize();
    try {
      const res = await allowedRt.callMcpTool("skill", { name: "demo" });
      assert.equal(getFirstText(res), "OVERRIDDEN_SKILL:demo");
    } finally {
      await allowedRt.dispose();
    }
  });

  it("truncates embedded <available_skills> description cleanly when exceeding maxDescriptionChars", () => {
    const fakeSkills = Array.from({ length: 10 }, (_, idx) => ({
      name: `skill-${idx}`,
      description: `Detailed description ${idx} ${"x".repeat(120)}`,
      filePath: `/tmp/skill-${idx}/SKILL.md`,
      baseDir: `/tmp/skill-${idx}`,
      sourceInfo: { path: `/tmp/skill-${idx}/SKILL.md`, source: "local" },
      disableModelInvocation: false,
    }));

    const desc = buildSkillToolDescription(fakeSkills, 900);
    assert.ok(desc.length <= 900, `Expected length <= 900, got ${desc.length}`);
    assert.match(desc, /<available_skills>/);
    assert.match(desc, /<\/available_skills>/);
    assert.match(desc, /<name>skill-0<\/name>/);
    assert.match(desc, /omitted due to description limit/);
    assert.doesNotMatch(desc, /skill-9/);

    // Tiny budget smaller than header + first skill falls back cleanly without overflowing
    const tinyDesc = buildSkillToolDescription(fakeSkills, 400);
    assert.match(tinyDesc, /Showing 0 of 10 skills \(10 omitted due to description limit\)/);
    assert.doesNotMatch(tinyDesc, /<available_skills>/);
  });

  it("exposes `skill` tool by default, loads/lists skills, hot-reloads on disk changes, and notifies MCP clients", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-skill-mcp-"));
    cleanupPaths.push(root);

    const workspace = path.join(root, "workspace");
    const pluginsDir = path.join(root, "plugins");
    const homeDir = path.join(root, "home");
    const agentDir = path.join(homeDir, ".pi", "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });

    writeSkillMd(
      path.join(workspace, ".pi", "skills", "deploy-check"),
      "name: deploy-check\ndescription: Verify release readiness with <tags> & checks.",
      "# Deploy Check\nRun `scripts/verify.sh` before deploying.",
    );
    mkdirSync(path.join(workspace, ".pi", "skills", "deploy-check", "scripts"), { recursive: true });
    writeFileSync(path.join(workspace, ".pi", "skills", "deploy-check", "scripts", "verify.sh"), "echo ok\n", "utf-8");

    writeSkillMd(
      path.join(agentDir, "skills", "secret-manual"),
      "name: secret-manual\ndescription: Only for explicit invocation\ndisable-model-invocation: true",
      "# Secret Manual\nExplicitly invoked.",
    );

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;
    const runtime = new PiToolRuntime(config, { agentDir, homeDir });
    await runtime.initialize();

    const server = await startHttpServer(runtime, {
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      stateless: false,
    });

    try {
      let listChangedCount = 0;
      const client = new Client({ name: "skill-test-client", version: "1.0.0" });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        listChangedCount++;
      });

      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
      try {
        const listed = await client.listTools();
        const skillTool = listed.tools.find((t) => t.name === "skill");
        assert.ok(skillTool);
        assert.equal(skillTool.annotations?.readOnlyHint, true);
        assert.match(skillTool.description ?? "", /<available_skills>/);
        assert.match(skillTool.description ?? "", /<name>deploy-check<\/name>/);
        assert.match(skillTool.description ?? "", /&lt;tags&gt; &amp; checks\./);
        assert.doesNotMatch(skillTool.description ?? "", /secret-manual/);

        // 1. Load visible skill
        const loadRes = await client.callTool({ name: "skill", arguments: { name: "deploy-check" } });
        assert.notEqual(loadRes.isError, true);
        const loadText = getFirstText(loadRes as { content: Array<{ type: string; text?: string }> });
        assert.match(loadText, /^<skill name="deploy-check" location="[^"]*deploy-check[\\/]+SKILL\.md">/);
        assert.match(loadText, /References are relative to .*deploy-check\./);
        assert.match(loadText, /# Deploy Check/);
        assert.doesNotMatch(loadText, /disable-model-invocation/);
        assert.match(loadText, /<skill_files baseDir="[^"]*deploy-check">/);
        assert.match(loadText, /- scripts\/verify\.sh/);

        // 2. Omit name to list available skills (excludes disable-model-invocation)
        const listRes = await client.callTool({ name: "skill", arguments: {} });
        const listText = getFirstText(listRes as { content: Array<{ type: string; text?: string }> });
        assert.match(listText, /deploy-check/);
        assert.doesNotMatch(listText, /secret-manual/);

        // 3. Explicitly requesting disable-model-invocation skill by exact name still loads it
        const hiddenRes = await client.callTool({ name: "skill", arguments: { name: "secret-manual" } });
        assert.notEqual(hiddenRes.isError, true);
        assert.match(
          getFirstText(hiddenRes as { content: Array<{ type: string; text?: string }> }),
          /# Secret Manual/,
        );

        // 4. Unknown skill returns isError with available list
        const missingRes = await client.callTool({ name: "skill", arguments: { name: "does-not-exist" } });
        assert.equal(missingRes.isError, true);
        assert.match(
          getFirstText(missingRes as { content: Array<{ type: string; text?: string }> }),
          /Available skills: deploy-check/,
        );

        // 5. Hot-reload: add a new skill on disk and load immediately without restarting server
        writeSkillMd(
          path.join(workspace, ".pi", "skills", "hot-added"),
          "name: hot-added\ndescription: Added at runtime",
          "Hot skill body",
        );
        const hotRes = await client.callTool({ name: "skill", arguments: { name: "hot-added" } });
        assert.notEqual(hotRes.isError, true);
        assert.match(getFirstText(hotRes as { content: Array<{ type: string; text?: string }> }), /Hot skill body/);

        // Wait briefly for tools/list_changed notification and verify updated description
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.ok(listChangedCount >= 1, `Expected tools/list_changed notification, got ${listChangedCount}`);
        const relisted = await client.listTools();
        const updatedSkillTool = relisted.tools.find((t) => t.name === "skill");
        assert.match(updatedSkillTool?.description ?? "", /<name>hot-added<\/name>/);
      } finally {
        await client.close();
      }
    } finally {
      await server.close();
      await runtime.dispose();
    }

    // Can disable `skill` tool cleanly via config
    config.skills.enabled = false;
    const disabledRuntime = new PiToolRuntime(config, { agentDir, homeDir });
    await disabledRuntime.initialize();
    try {
      assert.equal(disabledRuntime.listMcpTools().some((t) => t.name === "skill"), false);
    } finally {
      await disabledRuntime.dispose();
    }
  });

  it("supports CLI --skill flag, `list` skill summary, and real stdio MCP invocation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-skill-cli-"));
    cleanupPaths.push(root);

    const workspace = path.join(root, "workspace");
    const pluginsDir = path.join(root, "plugins");
    const extraSkillDir = path.join(root, "extra-skills");
    const configPath = path.join(root, "pi-mcp.config.json");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });

    writeSkillMd(
      path.join(extraSkillDir, "cli-demo"),
      "name: cli-demo\ndescription: Skill passed via --skill",
      "CLI skill instructions",
    );

    writeFileSync(
      configPath,
      JSON.stringify({
        cwd: workspace,
        pluginsDir,
        skills: {
          includeDefaultPaths: false,
        },
      }),
      "utf-8",
    );

    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, "list", "--skill="]),
      /Missing value for --skill/,
    );
    const listOut = await execFileAsync(process.execPath, [
      cliPath,
      "list",
      "--config",
      configPath,
      "--skill",
      extraSkillDir,
    ]);
    assert.match(listOut.stdout, /- skill \[builtin\]/);
    assert.match(listOut.stdout, /Discovered skills:/);
    assert.match(listOut.stdout, /- cli-demo \[path\]/);

    // Verify loadConfig resolves relative skills.paths from config file dir
    const relSkillConfig = path.join(root, "rel-skills.json");
    writeFileSync(
      relSkillConfig,
      JSON.stringify({
        cwd: workspace,
        pluginsDir,
        skills: {
          includeDefaultPaths: false,
          paths: ["./extra-skills"],
        },
      }),
      "utf-8",
    );
    const loadedCfg = loadConfig({ configPath: relSkillConfig });
    assert.deepEqual(loadedCfg.config.skills.paths, [extraSkillDir]);

    // Real stdio MCP server + client using config skills.paths
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "--config", relSkillConfig],
      stderr: "pipe",
    });
    const stdioClient = new Client({ name: "skill-stdio-client", version: "1.0.0" });
    await stdioClient.connect(stdioTransport);
    try {
      const tools = await stdioClient.listTools();
      const skillTool = tools.tools.find((t) => t.name === "skill");
      assert.ok(skillTool);
      assert.match(skillTool.description ?? "", /<name>cli-demo<\/name>/);

      const res = await stdioClient.callTool({ name: "skill", arguments: { name: "cli-demo" } });
      assert.notEqual(res.isError, true);
      assert.match(
        getFirstText(res as { content: Array<{ type: string; text?: string }> }),
        /CLI skill instructions/,
      );
    } finally {
      await stdioClient.close();
    }
  });
});
