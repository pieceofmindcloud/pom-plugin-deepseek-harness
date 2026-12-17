import assert from "node:assert/strict";
import { test } from "node:test";
import { bootPlan, defaultModelChange, forwardedPath, mountPrefix, parsePomModels, pomMcpEntry, pomPatch, rewriteScript } from "../../runtime/launcher.mjs";

test("the forwarded target keeps every byte of the query", () => {
  assert.equal(forwardedPath("/plugins/??@a/b.js,@c/d.js&rev=1"), "/plugins/??@a/b.js,@c/d.js&rev=1");
  assert.equal(forwardedPath("/"), "/");
});

test("only a plugin proxy route is accepted as the mount prefix", () => {
  assert.equal(mountPrefix("/api/ui/plugins/deepseek_harness/proxy"), "/api/ui/plugins/deepseek_harness/proxy");
  assert.equal(mountPrefix("/api/ui/plugins/deepseek_harness/proxy/extra"), "");
  assert.equal(mountPrefix("https://evil.example/"), "");
  assert.equal(mountPrefix(undefined), "");
});

test("the boot plan points every harness URL under the mount prefix", () => {
  const html = [
    '<base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = {"entries":[{"url":"/plugins/??@x/client.js&rev=1"}]}</script>',
    '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=2"></script>',
    '<script type="module" crossorigin src="./assets/index-A.js"></script>',
    '<link rel="stylesheet" crossorigin href="./assets/index-B.css">',
    '<link rel="modulepreload" crossorigin href="./assets/vendor-C.js">',
  ].join("\n");
  const plan = bootPlan(html, "/api/ui/plugins/demo/proxy");
  assert.deepEqual(plan.styles, ["/api/ui/plugins/demo/proxy/assets/index-B.css"]);
  assert.deepEqual(
    plan.steps.map((step) => step.kind),
    ["inline", "script", "module"],
  );
  assert.match(plan.steps[0].code, /"url":"\/api\/ui\/plugins\/demo\/proxy\/plugins\/\?\?@x\/client\.js&rev=1"/);
  assert.equal(plan.steps[1].url, "/api/ui/plugins/demo/proxy/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=2");
  assert.equal(plan.steps[2].url, "/api/ui/plugins/demo/proxy/assets/index-A.js");
});

test("harness bundles resolve their origin and mount point through the plugin", () => {
  const source = [
    'const root = document.getElementById("root");',
    "const origin = globalThis.location?.origin;",
    "const location = globalThis.location;",
    "const here = window.location.origin;",
    "const source = new EventSource(EVENTS_ENDPOINT);",
    "isLoopback: isLoopbackHostname(pageLocation.hostname),",
  ].join("\n");
  const rewritten = rewriteScript(source);
  assert.match(rewritten, /getElementById\("dsh-root"\)/);
  assert.match(rewritten, /\(globalThis\.__DSH_POM__\?\.origin \?\? globalThis\.location\?\.origin\)/);
  assert.match(rewritten, /const location = globalThis\.__DSH_POM__ \?\? globalThis\.location;/);
  assert.match(rewritten, /\(globalThis\.__DSH_POM__\?\.origin \?\? window\.location\.origin\)/);
  assert.match(rewritten, /new EventSource\(new URL\(EVENTS_ENDPOINT, globalThis\.__DSH_POM__ \?\? location\.href\)\)/);
  assert.match(rewritten, /isLoopback: \(globalThis\.__DSH_POM__ !== void 0 \|\| isLoopbackHostname\(pageLocation\.hostname\)\),/);
});

test("POM model parsing includes valid context and output limits", () => {
  assert.deepEqual(
    parsePomModels({
      data: [
        { id: " qwen ", context_length: 65536, max_tokens: 8192 },
        { id: "alias", max_input_tokens: 32768, top_provider: { max_completion_tokens: 4096 } },
        { id: "pending", context_length: 0, max_tokens: null },
        { id: "qwen", context_length: 1, max_tokens: 1 },
        { max_tokens: 20 },
      ],
    }),
    [
      { id: "qwen", name: "qwen", contextWindow: 65536, maxTokens: 8192 },
      { id: "alias", name: "alias", contextWindow: 32768, maxTokens: 4096 },
      { id: "pending", name: "pending" },
    ],
  );
});

test("the live patch carries only the POM route", () => {
  assert.deepEqual(pomPatch([], "http://127.0.0.1:8080/v1"), []);
  const patch = pomPatch([
    { id: "a", name: "a", contextWindow: 65536, maxTokens: 8192 },
    { id: "b", name: "b" },
  ], "http://127.0.0.1:8080/v1");
  assert.equal(patch.length, 1, "reloading agent-default-model takes the session controller down");
  assert.deepEqual(patch[0], {
    id: "llm-pi-ai",
    config: {
      providers: {
        pom: {
          displayName: "POM",
          api: "openai-completions",
          baseURL: "http://127.0.0.1:8080/v1",
          apiKeyEnv: "DSH_POM_LLM_API_KEY",
          models: [
            { id: "a", name: "a", contextWindow: 65536, maxTokens: 8192 },
            { id: "b", name: "b" },
          ],
        },
      },
    },
  });
});

test("the default model moves to POM without overriding a real choice", () => {
  const base = { provider: "deepseek-official", model: "deepseek-flash" };
  const models = [{ id: "a" }, { id: "b" }];
  assert.deepEqual(defaultModelChange(base, base, models), { provider: "pom", model: "a" });
  assert.equal(defaultModelChange(base, base, []), undefined, "no POM model to point at");
  assert.equal(defaultModelChange({ provider: "pom", model: "b" }, base, models), undefined, "still served");
  assert.deepEqual(defaultModelChange({ provider: "pom", model: "gone" }, base, models), { provider: "pom", model: "a" });
  assert.equal(
    defaultModelChange({ provider: "anthropic", model: "claude" }, base, models),
    undefined,
    "the user picked another provider",
  );
});

test("dsh 0.1.7 document-relative combo URLs also go under the mount prefix", () => {
  const html = [
    '<script>globalThis["__DSH_BOOT__"] = {"entries":[{"id":"@x/a","url":"plugins/??@x/a/client.js&rev=1"},{"id":"@x/b","url":"/plugins/??@x/b/client.js&rev=2"}]}</script>',
    '<script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=2"></script>',
    '<script type="module" crossorigin src="./assets/index-A.js"></script>',
  ].join("\n");
  const plan = bootPlan(html, "/api/ui/plugins/demo/proxy");
  assert.equal(plan.steps[1].url, "/api/ui/plugins/demo/proxy/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=2");
  assert.equal(plan.steps[2].url, "/api/ui/plugins/demo/proxy/assets/index-A.js");
  assert.match(plan.steps[0].code, /"url":"\/api\/ui\/plugins\/demo\/proxy\/plugins\/\?\?@x\/a\/client\.js&rev=1"/);
  assert.match(plan.steps[0].code, /"url":"\/api\/ui\/plugins\/demo\/proxy\/plugins\/\?\?@x\/b\/client\.js&rev=2"/);
});

test("document.baseURI reads resolve under the POM proxy base", () => {
  const source = 'const url = new URL(REMOTE_STREAM_MUX_PATH.slice(1), globals.__DSH_TRANSPORT__?.streamBaseUrl ?? document.baseURI);';
  const rewritten = rewriteScript(source);
  assert.equal(rewritten, 'const url = new URL(REMOTE_STREAM_MUX_PATH.slice(1), globals.__DSH_TRANSPORT__?.streamBaseUrl ?? (globalThis.__DSH_POM_BASE__ ?? document.baseURI));');
  const globalThisStub = { __DSH_POM_BASE__: "http://node:8080/api/ui/plugins/deepseek_harness/proxy/" };
  const url = new URL("api/remote.mux", globalThisStub.__DSH_POM_BASE__);
  assert.equal(url.pathname, "/api/ui/plugins/deepseek_harness/proxy/api/remote.mux");
});

test("POM's /mcp is the harness's MCP server pom, its key only a credential reference", () => {
  const url = "http://127.0.0.1:8080/mcp";
  assert.deepEqual(pomMcpEntry(url), {
    id: "mcp-manager",
    config: {
      servers: {
        pom: {
          transport: "streamable-http",
          url,
          headers: { Authorization: "Bearer ${credential:DSH_POM_MCP_API_KEY}" },
        },
      },
    },
  });
  assert.deepEqual(pomPatch([], "http://127.0.0.1:8080/v1", url), [pomMcpEntry(url)]);
  const both = pomPatch([{ id: "a", name: "a" }], "http://127.0.0.1:8080/v1", url);
  assert.deepEqual(both.map((entry) => entry.id), ["llm-pi-ai", "mcp-manager"]);
  assert.deepEqual(pomPatch([{ id: "a", name: "a" }], "http://127.0.0.1:8080/v1").map((entry) => entry.id), ["llm-pi-ai"]);
});
