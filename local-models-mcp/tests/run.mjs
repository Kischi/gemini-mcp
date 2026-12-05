// End-to-end test: starts the fake LM Studio and the stdio server, speaks MCP to it over stdin/stdout.
// Run: node local-models-mcp/tests/run.mjs   (node 18+, no dependencies)
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env, PORT: "9556", DELAY: "3000", API_KEY: "segredo" };
const mock = spawn(process.execPath, [path.join(dir, "mock_local.mjs")], { env, stdio: ["ignore", "inherit", "inherit"] });
await new Promise((r) => setTimeout(r, 500));

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
const srv = spawn(process.execPath, [path.join(dir, "..", "server.mjs")], {
  env: { ...process.env, LMSTUDIO_URL: "http://localhost:9556/v1", LMSTUDIO_API_KEY: "segredo", LMSTUDIO_WAIT_SECONDS: "1",
    DRAWTHINGS_URL: "http://localhost:9556", DRAWTHINGS_OUTPUT_DIR: OUT },
  stdio: ["pipe", "pipe", "inherit"],
});
const pending = new Map();
readline.createInterface({ input: srv.stdout }).on("line", (l) => {
  const m = JSON.parse(l);
  pending.get(m.id)?.(m);
});
let n = 0;
const rpc = (method, params) => new Promise((ok) => { const id = ++n; pending.set(id, ok); srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
const txt = (r) => r.content.map((c) => c.text).join("\n");

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"} ${name}`); if (!ok) failed++; };

try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  check("initialize negotiates version", init.result.protocolVersion === "2025-06-18");
  srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = (await rpc("tools/list")).result.tools.map((t) => t.name);
  check("tools/list", ["generate_image", "delegate", "check_job", "list_models", "list_jobs"].every((t) => tools.includes(t)));

  const models = JSON.parse(txt(await call("list_models")));
  check("list_models: default is the loaded chat model", models.default_model === "gemma-3-12b" && models.models.length === 5 && models.models[2].state === "not-loaded" && models.models[0].kind === "other");

  const fast = await call("delegate", { task: "resuma isto", context: "texto longo" });
  check("delegate fast answer, default model", /ECHO\[gemma-3-12b\]/.test(fast.content[0].text) && /<context>\ntexto longo/.test(fast.content[0].text));

  const sys = await call("delegate", { task: "oi", model: "gemma-3-12b", system: "Seja breve agora" });
  check("delegate honours model and system", /ECHO\[gemma-3-12b\] system=Seja breve agora/.test(sys.content[0].text));

  const think = await call("delegate", { task: "think about it" });
  check("strips <think> by default", !/pensando/.test(txt(think)));
  const think2 = await call("delegate", { task: "think about it", include_reasoning: true });
  check("include_reasoning returns it", /Reasoning:\npensando/.test(txt(think2)));

  const slow = JSON.parse(txt(await call("delegate", { task: "slow task" })));
  check("slow delegate returns job_id", slow.status === "running" && slow.job_id);
  // concurrency: list_jobs answers while the slow job runs
  const lj = JSON.parse(txt(await call("list_jobs")));
  check("list_jobs shows running job first", lj.jobs[0].job_id === slow.job_id && lj.jobs[0].status === "running");
  const still = JSON.parse(txt(await call("check_job", { job_id: slow.job_id })));
  check("check_job while running", still.status === "running");
  await new Promise((r) => setTimeout(r, 3000));
  const fin = await call("check_job", { job_id: slow.job_id });
  check("check_job after finish", /ECHO\[gemma-3-12b\].*slow task/.test(fin.content[0].text));

  const unloaded = await call("delegate", { task: "x", model: "qwen3-8b" });
  check("refuses a model that is not loaded", unloaded.isError && /not loaded/.test(txt(unloaded)));

  const bad = await call("delegate", { task: "x", model: "missing-model" });
  check("LM Studio error surfaces as tool error", bad.isError && /404/.test(txt(bad)));
  const nojob = await call("check_job", { job_id: "nope" });
  check("unknown job is a tool error", nojob.isError);
  const empty = await call("delegate", { task: "  " });
  check("empty task rejected", empty.isError);
  const unk = await rpc("tools/call", { name: "nope", arguments: {} });
  check("unknown tool is rpc error", unk.error?.code === -32602);

  // Draw Things
  const img = await call("generate_image", { prompt: "a red cube", width: 512, steps: 8 });
  const meta = JSON.parse(img.content.at(-1).text);
  check("generate_image inline + saved", img.content[0].type === "image" && fs.existsSync(meta.files[0]));
  const sent = await (await fetch("http://localhost:9556/last-image-body")).json();
  check("only given settings are sent", sent.route === "/sdapi/v1/txt2img" && sent.width === 512 && sent.steps === 8 && !("height" in sent) && !("model" in sent)
    && sent.strength === 1 && sent.negative_prompt === "" && Number.isInteger(sent.seed) && sent.seed >= 0 && meta.seed === sent.seed);
  const i2i = await call("generate_image", { prompt: "make it blue", image_path: meta.files[0], batch_count: 2 });
  const sent2 = await (await fetch("http://localhost:9556/last-image-body")).json();
  check("img2img route, strength, init image", sent2.route === "/sdapi/v1/img2img" && sent2.strength === 0.7 && sent2.init_images[0] > 0);
  check("batch of 2 saved", JSON.parse(i2i.content.at(-1).text).files.length === 2);
  const rel = await call("generate_image", { prompt: "x", image_path: "rel.png" });
  check("relative image_path rejected", rel.isError);
  const slowImg = JSON.parse(txt(await call("generate_image", { prompt: "slow castle" })));
  check("slow image returns job_id", slowImg.status === "running");
  await new Promise((r) => setTimeout(r, 3000));
  const slowFin = await call("check_job", { job_id: slowImg.job_id });
  check("check_job returns image", slowFin.content[0].type === "image");
  const lj2 = JSON.parse(txt(await call("list_jobs")));
  check("list_jobs shows image type", lj2.jobs[0].type === "image" && lj2.jobs[0].files.length === 1);

  mock.kill(); await new Promise((r) => setTimeout(r, 300));
  const down = await call("list_models");
  check("LM Studio offline gives a helpful error", down.isError && /start the server/.test(txt(down)));
  const dtDown = await call("generate_image", { prompt: "x" });
  check("Draw Things offline gives a helpful error", dtDown.isError && /API Server/.test(txt(dtDown)));
} finally {
  mock.kill(); srv.kill(); fs.rmSync(OUT, { recursive: true, force: true });
}
console.log(failed ? `${failed} FAILED` : "ALL OK");
process.exit(failed ? 1 : 0);
