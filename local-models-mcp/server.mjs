#!/usr/bin/env node
// Local MCP connector for Claude: LM Studio (text) and Draw Things (images). Stdio, no dependencies, no OAuth, no Docker.
//
// Claude (Desktop or Code) starts this process and talks JSON-RPC over stdin/stdout, one message per line.
// Text tasks go to LM Studio's OpenAI-compatible server (default http://localhost:1234/v1) and images to
// Draw Things' HTTP API server (default http://localhost:7860), so local models do the work and Claude reviews it.
//
// Tools: delegate, list_models, generate_image, check_job, list_jobs
//
// Environment (all optional):
//   LMSTUDIO_URL            base URL of the OpenAI-compatible API   (default http://localhost:1234/v1)
//   LMSTUDIO_API_KEY        sent as "Authorization: Bearer …" if LM Studio requires a token
//   LMSTUDIO_DEFAULT_MODEL  model id used when delegate gets no model (default: first loaded chat model)
//   LMSTUDIO_WAIT_SECONDS   how long delegate waits before returning a job_id   (default 50)
//   LMSTUDIO_TIMEOUT_SECONDS hard limit for one generation                    (default 1800)
//   LMSTUDIO_ALLOW_LOAD     "1" lets delegate use a model that is not loaded yet (LM Studio then loads it,
//                           which can take most of the RAM). Default: only models already loaded.
//   DRAWTHINGS_URL          Draw Things HTTP API server                         (default http://localhost:7860)
//   DRAWTHINGS_OUTPUT_DIR   where generated images are saved   (default ~/Pictures/Claude Draw Things)
//
// stdout carries only protocol messages; logs go to stderr.

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const BASE = (process.env.LMSTUDIO_URL || "http://localhost:1234/v1").replace(/\/+$/, "");
const API_KEY = process.env.LMSTUDIO_API_KEY || "";
const DEFAULT_MODEL = process.env.LMSTUDIO_DEFAULT_MODEL || "";
const WAIT_MS = num(process.env.LMSTUDIO_WAIT_SECONDS, 50) * 1000;
const TIMEOUT_MS = num(process.env.LMSTUDIO_TIMEOUT_SECONDS, 1800) * 1000;
const MAX_JOBS = 50;
const ALLOW_LOAD = process.env.LMSTUDIO_ALLOW_LOAD === "1";
const DT_BASE = (process.env.DRAWTHINGS_URL || "http://localhost:7860").replace(/\/+$/, "");
const DT_OUT = process.env.DRAWTHINGS_OUTPUT_DIR || path.join(os.homedir(), "Pictures", "Claude Draw Things");
const INLINE_MAX = 1_500_000; // bytes of PNG shown inline in the chat; larger images are only saved to disk

const SERVER_INFO = { name: "local-models", version: "1.1.0" };
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "Delegates work to local models running in LM Studio on this computer. Use delegate for self-contained tasks " +
  "(drafts, summaries, translations, extraction, boilerplate code, first-pass reviews) and review what comes back " +
  "before using it: local models are smaller and make more mistakes. Put everything the model needs in task and " +
  "context; it cannot see this conversation, files or tools. If delegate returns a job_id, call check_job later. " +
  "list_models shows which models are available. generate_image makes images with Draw Things on this Mac, " +
  "using the model and settings currently selected in the app unless you pass them; it is slow, so expect a job_id " +
  "and call check_job.";
const DEFAULT_SYSTEM =
  "You are a capable assistant working for another AI (Claude), which delegated this task to you and will review " +
  "your answer. Do exactly the task, use only the context given, and say plainly when something is missing or you " +
  "are unsure instead of guessing. Answer in the language of the task. Return only the result, with no preamble.";

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

// ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: "delegate",
    description:
      "Send a task to a local model in LM Studio and get its answer. The model sees only what you pass here, so " +
      "include all needed material in context. Returns the answer, or a job_id if the model takes longer than " +
      "about a minute (then call check_job). Review the answer before relying on it.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "What the local model should do, stated completely." },
        context: {
          type: "string",
          description: "Optional material to work on: a text to summarize, code to refactor, data to extract from.",
        },
        model: {
          type: "string",
          description: "Model id from list_models. Omit to use the default (LMSTUDIO_DEFAULT_MODEL or the first loaded model).",
        },
        system: { type: "string", description: "Optional system prompt that replaces the default one." },
        temperature: { type: "number", minimum: 0, maximum: 2, description: "Optional sampling temperature." },
        max_tokens: { type: "integer", minimum: 1, description: "Optional cap on the answer length." },
        include_reasoning: {
          type: "boolean",
          default: false,
          description: "Also return the model's reasoning (<think> blocks or reasoning_content), if it produced any.",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "generate_image",
    description:
      "Generate an image locally with Draw Things (its HTTP API server must be on). Uses the model, sampler and " +
      "settings selected in the app unless given here. Pass image_path to transform an existing image (img2img). " +
      "Saves PNG files to disk and shows them inline when small enough. Usually returns a job_id: call check_job. " +
      "To edit with an instruction (\"make the apple green\"), the app must have an edit model selected, such as Qwen Image Edit.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to draw. Most local image models work best with English prompts." },
        negative_prompt: { type: "string" },
        width: { type: "integer", minimum: 64, maximum: 4096, description: "Multiple of 64. Default: the app's setting." },
        height: { type: "integer", minimum: 64, maximum: 4096, description: "Multiple of 64. Default: the app's setting." },
        steps: { type: "integer", minimum: 1, maximum: 150 },
        guidance_scale: { type: "number", minimum: 0, maximum: 50, description: "CFG / text guidance." },
        seed: { type: "integer", description: "Fixed seed for reproducible results; omit or -1 for a random one (returned in the result)." },
        model: { type: "string", description: "Model file name as Draw Things knows it, e.g. sd_xl_base_1.0_f16.ckpt." },
        sampler: { type: "string", description: "Sampler name as shown in Draw Things, e.g. DPM++ 2M Karras." },
        batch_count: { type: "integer", minimum: 1, maximum: 4, default: 1 },
        image_path: { type: "string", description: "Absolute path of a local PNG/JPEG to transform (img2img)." },
        strength: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description:
            "img2img only. Classic models (SD 1.5, SDXL, FLUX dev): how much to change the image, 0.4–0.8 (default 0.7). " +
            "Instruction edit models (Qwen Image Edit, FLUX.2 klein KV): use 1, and write the change as an instruction in prompt. " +
            "Edit models are slow at the app's default steps: pass steps (e.g. 8 with a Lightning LoRA, else 20–30).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "check_job",
    description: "Get the result of a delegate or generate_image call that returned a job_id because it was still working.",
    inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
  },
  {
    name: "list_models",
    description: "List the models LM Studio offers (GET /v1/models), and which one delegate uses by default.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_jobs",
    description: "List recent delegate and generate_image jobs (newest first) with status and task. Use it to find a lost job_id.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: MAX_JOBS, default: 10 } },
    },
  },
];

async function callTool(name, args) {
  switch (name) {
    case "delegate":
      return delegate(args);
    case "check_job":
      return checkJob(args);
    case "list_models":
      return listModels();
    case "list_jobs":
      return listJobs(args);
    case "generate_image":
      return generateImage(args);
    default:
      throw rpcError(-32602, `Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- HTTP

// node:http instead of fetch: fetch (undici) gives up after 300 s without response headers, and both
// LM Studio and Draw Things send nothing until the whole answer or image is ready.
function httpRequest(url, { method = "GET", headers = {}, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body === undefined ? undefined : Buffer.from(body);
    const req = (u.protocol === "https:" ? https : http).request(
      u,
      { method, headers: data ? { ...headers, "content-length": data.length } : headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          clearTimeout(timer);
          const status = res.statusCode;
          resolve({ status, ok: status >= 200 && status < 300, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", fail);
      },
    );
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    }, timeoutMs);
    function fail(e) {
      clearTimeout(timer);
      reject(e);
    }
    req.on("error", fail);
    req.end(data);
  });
}

// ---------------------------------------------------------------- LM Studio

async function lmstudio(path, { method = "GET", body, timeoutMs = 15_000, root = BASE } = {}) {
  const headers = { "content-type": "application/json" };
  if (API_KEY) headers.authorization = `Bearer ${API_KEY}`;
  let res;
  try {
    res = await httpRequest(root + path, { method, headers, body: body ? JSON.stringify(body) : undefined, timeoutMs });
  } catch (e) {
    if (e.name === "TimeoutError") throw new Error(`LM Studio did not answer within ${Math.round(timeoutMs / 1000)} s.`);
    throw new Error(
      `Could not reach LM Studio at ${BASE} (${e.code || e.message}). ` +
        "Open LM Studio, go to the Developer tab and start the server (or run: lms server start).",
    );
  }
  const raw = res.text;
  let json;
  try {
    json = JSON.parse(raw);
  } catch {}
  if (!res.ok) {
    const msg = json?.error?.message || json?.error || raw.slice(0, 1000);
    throw new Error(`LM Studio error ${res.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  return json;
}

const isChatModel = (id) => !/embed/i.test(id);

// Models with their load state. LM Studio's native REST API (/api/v0/models) says which are loaded;
// if it is not there (another OpenAI-compatible server), fall back to /v1/models with state unknown.
async function fetchModels() {
  try {
    const json = await lmstudio("/api/v0/models", { root: BASE.replace(/\/v1$/, "") });
    if (Array.isArray(json?.data))
      return json.data
        .filter((m) => m.id)
        .map((m) => ({
          id: m.id,
          // Only llm/vlm can chat. Bionic's "model-extension-pack" (voice models such as phonon) report
          // type llm and state loaded but are refused by /v1/chat/completions.
          kind:
            (m.type === "llm" || m.type === "vlm") && m.publisher !== "model-extension-pack" && isChatModel(m.id)
              ? "chat"
              : m.type === "embeddings"
                ? "embedding"
                : "other",
          state: m.state === "loaded" ? "loaded" : "not-loaded",
        }));
  } catch (e) {
    if (/Could not reach/.test(e.message)) throw e;
  }
  const json = await lmstudio("/models");
  return (json?.data || [])
    .filter((m) => m.id)
    .map((m) => ({ id: m.id, kind: isChatModel(m.id) ? "chat" : "embedding", state: "unknown" }));
}

const loadHint =
  "Load it yourself in LM Studio or Bionic first (pick a size that fits in free memory), or set " +
  "LMSTUDIO_ALLOW_LOAD=1 to let the connector load models on demand.";

async function resolveModel(asked) {
  const models = await fetchModels();
  const chat = models.filter((m) => m.kind === "chat");
  const wanted = asked || DEFAULT_MODEL;
  if (wanted) {
    const m = models.find((x) => x.id === wanted);
    if (m?.state === "not-loaded" && !ALLOW_LOAD)
      throw new Error(`Model ${wanted} is not loaded, and loading it can use most of this computer's memory. ${loadHint}`);
    return wanted;
  }
  const loaded = chat.find((m) => m.state === "loaded") || chat.find((m) => m.state === "unknown");
  if (loaded) return loaded.id;
  if (chat.length && ALLOW_LOAD) return chat[0].id;
  throw new Error(chat.length ? `No chat model is loaded. ${loadHint}` : "LM Studio lists no chat models. Download one first.");
}

async function listModels() {
  const models = await fetchModels();
  const chat = models.filter((m) => m.kind === "chat");
  const def =
    DEFAULT_MODEL || (chat.find((m) => m.state === "loaded") || chat.find((m) => m.state === "unknown"))?.id || null;
  return text({
    base_url: BASE,
    default_model: def,
    allow_load: ALLOW_LOAD,
    models,
    hint: models.length
      ? ALLOW_LOAD
        ? undefined
        : "delegate only uses models whose state is loaded (or unknown)."
      : "No models listed. Download a model in LM Studio.",
  });
}

// Split <think>…</think> reasoning (Qwen, DeepSeek-R1 and others) from the answer.
function splitReasoning(content, reasoningField) {
  let answer = String(content || "");
  const parts = reasoningField ? [String(reasoningField)] : [];
  answer = answer.replace(/<think>([\s\S]*?)<\/think>/gi, (_, r) => {
    parts.push(r.trim());
    return "";
  });
  const open = answer.match(/^\s*<think>([\s\S]*)$/i); // unterminated (cut off by max_tokens)
  if (open) {
    parts.push(open[1].trim());
    answer = "";
  }
  return { answer: answer.trim(), reasoning: parts.filter(Boolean).join("\n\n") };
}

// ---------------------------------------------------------------- jobs (memory only: they live as long as this process)

const jobs = new Map();

function startJob(type, params, worker) {
  const job = { id: crypto.randomUUID(), type, status: "running", created: new Date().toISOString(), params };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value);
  const done = worker(job).then(
    (output) => Object.assign(job, { status: "complete", finished: new Date().toISOString(), output }),
    (e) => {
      log(`job ${job.id} failed: ${e.message || e}`);
      return Object.assign(job, { status: "errored", finished: new Date().toISOString(), error: String(e.message || e) });
    },
  );
  return { job, done };
}

async function delegate(args) {
  if (!String(args.task || "").trim()) return toolError("task is required");
  const model = await resolveModel(args.model);
  const params = {
    task: args.task,
    context: args.context,
    model,
    system: args.system,
    temperature: args.temperature,
    max_tokens: args.max_tokens,
    include_reasoning: !!args.include_reasoning,
  };
  const { job, done } = startJob("text", params, runDelegate);
  const fin = await waitFor(done);
  if (!fin) {
    return text({
      job_id: job.id,
      status: "running",
      model,
      hint: "The local model is still working. Call check_job with this job_id in 30–60 seconds.",
    });
  }
  return jobResult(fin);
}

const waitFor = (done) => Promise.race([done, new Promise((ok) => setTimeout(() => ok(null), WAIT_MS).unref())]);

async function runDelegate(job) {
  const p = job.params;
  const messages = [{ role: "system", content: p.system || DEFAULT_SYSTEM }];
  const user = p.context ? `${p.task}\n\n<context>\n${p.context}\n</context>` : p.task;
  messages.push({ role: "user", content: user });

  const body = { model: p.model, messages, stream: false };
  if (p.temperature !== undefined) body.temperature = p.temperature;
  if (p.max_tokens !== undefined) body.max_tokens = p.max_tokens;

  const started = Date.now();
  const json = await lmstudio("/chat/completions", { method: "POST", body, timeoutMs: TIMEOUT_MS });
  const choice = json?.choices?.[0];
  if (!choice) throw new Error(`LM Studio returned no choices: ${JSON.stringify(json).slice(0, 500)}`);
  const { answer, reasoning } = splitReasoning(choice.message?.content, choice.message?.reasoning_content ?? choice.message?.reasoning);
  return {
    answer,
    reasoning,
    model: json.model || p.model,
    finish_reason: choice.finish_reason,
    usage: json.usage,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  };
}

function checkJob({ job_id }) {
  const job = jobs.get(job_id);
  if (!job) return toolError("No such job. Jobs are kept in memory and are lost when Claude restarts the connector.");
  if (job.status === "running") return text({ job_id, status: "running", hint: "Still working — check again in 30 seconds." });
  return jobResult(job);
}

function jobResult(job) {
  if (job.status === "errored") return toolError(job.error);
  if (job.type === "image") return imageResult(job);
  const o = job.output;
  const content = [];
  if (job.params.include_reasoning && o.reasoning) content.push({ type: "text", text: `Reasoning:\n${o.reasoning}` });
  content.push({ type: "text", text: o.answer || "(The model returned an empty answer.)" });
  const meta = { job_id: job.id, model: o.model, finish_reason: o.finish_reason, seconds: o.seconds, usage: o.usage };
  if (o.finish_reason === "length") meta.warning = "The answer was cut off by max_tokens or the context length.";
  content.push({ type: "text", text: JSON.stringify(meta) });
  return { content };
}

function listJobs({ limit = 10 } = {}) {
  const rows = [...jobs.values()]
    .reverse()
    .slice(0, Math.min(Math.max(limit, 1), MAX_JOBS))
    .map((j) => ({
      job_id: j.id,
      type: j.type,
      status: j.status,
      created: j.created,
      model: j.params.model,
      task: (j.params.task || j.params.prompt || "").slice(0, 120),
      files: j.output?.files,
      error: j.error,
    }));
  return text({ jobs: rows });
}

// ---------------------------------------------------------------- Draw Things (A1111-compatible HTTP API)

async function generateImage(args) {
  if (!String(args.prompt || "").trim()) return toolError("prompt is required");
  if (args.image_path && !path.isAbsolute(args.image_path)) return toolError("image_path must be an absolute path");
  const { job, done } = startJob("image", { ...args }, runImage);
  const fin = await waitFor(done);
  if (!fin) {
    return text({
      job_id: job.id,
      status: "running",
      hint: "Draw Things is still drawing. Call check_job with this job_id in about a minute.",
    });
  }
  return jobResult(fin);
}

async function runImage(job) {
  const p = job.params;
  // Model, size, steps, sampler and guidance left out keep the values selected in the Draw Things app.
  // Prompt, negative prompt, seed and strength are always sent: the app's own values would leak the
  // picture on its canvas (strength < 1), its fixed seed and its current negative prompt into this request.
  const seed = Number.isInteger(p.seed) && p.seed >= 0 ? p.seed : crypto.randomInt(0, 2 ** 31);
  const body = { prompt: p.prompt, negative_prompt: p.negative_prompt ?? "", seed, strength: 1 };
  for (const k of ["width", "height", "steps", "guidance_scale", "model", "sampler", "batch_count"])
    if (p[k] !== undefined && p[k] !== null) body[k] = p[k];
  let route = "/sdapi/v1/txt2img";
  if (p.image_path) {
    const bytes = await fsp.readFile(p.image_path).catch((e) => {
      throw new Error(`Could not read image_path: ${e.code || e.message}`);
    });
    body.init_images = [bytes.toString("base64")];
    body.strength = p.strength ?? 0.7;
    route = "/sdapi/v1/img2img";
  }

  const started = Date.now();
  let res;
  try {
    res = await httpRequest(DT_BASE + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: TIMEOUT_MS,
    });
  } catch (e) {
    if (e.name === "TimeoutError")
      throw new Error(
        `Draw Things did not finish within ${TIMEOUT_MS / 1000} s (it may still be drawing in the app). ` +
          "Use fewer steps or a smaller size, or raise LMSTUDIO_TIMEOUT_SECONDS.",
      );
    throw new Error(
      `Could not reach Draw Things at ${DT_BASE} (${e.code || e.message}). In Draw Things, open the ` +
        "settings, turn on API Server with protocol HTTP and port 7860, and keep the app open.",
    );
  }
  const raw = res.text;
  if (!res.ok) throw new Error(`Draw Things error ${res.status}: ${raw.slice(0, 1000)}`);
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`Draw Things returned something that is not JSON: ${raw.slice(0, 300)}`);
  }
  const images = (json.images || []).filter(Boolean);
  if (!images.length) throw new Error("Draw Things returned no images.");

  await fsp.mkdir(DT_OUT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const files = [];
  for (const [i, b64] of images.entries()) {
    const file = path.join(DT_OUT, `${stamp}-${job.id.slice(0, 8)}${images.length > 1 ? `-${i + 1}` : ""}.png`);
    await fsp.writeFile(file, Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ""), "base64"));
    files.push(file);
  }
  return { files, seed, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

async function imageResult(job) {
  const content = [];
  for (const f of job.output.files) {
    const bytes = await fsp.readFile(f).catch(() => null);
    if (bytes && bytes.length <= INLINE_MAX) content.push({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" });
  }
  content.push({ type: "text", text: JSON.stringify({ job_id: job.id, files: job.output.files, seed: job.output.seed, seconds: job.output.seconds }) });
  return { content };
}

// ---------------------------------------------------------------- MCP over stdio

const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const toolError = (message) => ({ content: [{ type: "text", text: message }], isError: true });
const rpcError = (code, message) => Object.assign(new Error(message), { rpc: { code, message } });
const log = (...a) => console.error("[local-models-mcp]", ...a);

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null; // notification
  try {
    let result;
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        result = {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call":
        try {
          result = await callTool(params?.name, params?.arguments || {});
        } catch (e) {
          if (e.rpc) throw e;
          result = toolError(`Error: ${e.message}`);
        }
        break;
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
    return { jsonrpc: "2.0", id, result };
  } catch (e) {
    return { jsonrpc: "2.0", id, error: e.rpc || { code: -32603, message: e.message } };
  }
}

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

let inFlight = 0;
let stdinEnded = false;
const maybeExit = () => stdinEnded && inFlight === 0 && process.exit(0);

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async (line) => {
  if (!line.trim()) return;
  inFlight++;
  try {
    await handleLine(line);
  } finally {
    inFlight--;
    maybeExit();
  }
});

async function handleLine(line) {
  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  // Each request is handled on its own, so a slow delegate never blocks check_job or list_models.
  if (Array.isArray(payload)) {
    const replies = (await Promise.all(payload.map(handleRpc))).filter(Boolean);
    if (replies.length) write(replies);
  } else {
    const reply = await handleRpc(payload);
    if (reply) write(reply);
  }
}
// Client closed stdin: finish the requests already received, then exit (running jobs are dropped).
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
log(`ready, LM Studio at ${BASE}, Draw Things at ${DT_BASE}`);
