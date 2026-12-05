// Fake LM Studio: GET /v1/models, POST /v1/chat/completions. A task containing "slow" takes DELAY ms;
// a task containing "think" answers with a <think> block. Requires the Bearer token when API_KEY is set.
import http from "node:http";
const PORT = Number(process.env.PORT || 9556), DELAY = Number(process.env.DELAY || 3000), KEY = process.env.API_KEY || "";
http.createServer(async (req, res) => {
  const send = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (KEY && (req.url.startsWith("/v1/") || req.url.startsWith("/api/")) && req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: "bad token" } });
  if (req.method === "GET" && req.url === "/api/v0/models" && !process.env.NO_NATIVE)
    return send(200, { object: "list", data: [
      { id: "phonon-40m-multilingual", type: "llm", publisher: "model-extension-pack", state: "loaded" },
      { id: "text-embedding-nomic", type: "embeddings", state: "not-loaded" },
      { id: "qwen3-8b", type: "llm", state: "not-loaded" },
      { id: "gemma-3-12b", type: "llm", state: "loaded" },
      { id: "missing-model", type: "llm", state: "loaded" } ] });
  if (req.method === "GET" && req.url === "/v1/models")
    return send(200, { object: "list", data: [{ id: "text-embedding-nomic" }, { id: "qwen3-8b" }, { id: "gemma-3-12b" }] });
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let raw = ""; for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    if (body.model === "missing-model") return send(404, { error: { message: `Model ${body.model} not found` } });
    const user = body.messages.at(-1).content;
    if (/slow/.test(user)) await new Promise((r) => setTimeout(r, DELAY));
    let content = `ECHO[${body.model}] system=${body.messages[0].content.slice(0, 20)} | ${user}`;
    if (/think/.test(user)) content = `<think>pensando...</think>\n${content}`;
    return send(200, { model: body.model, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  }
  // Fake Draw Things (same server, for simplicity): returns a 1x1 PNG per batch_count, records the last body.
  if (req.method === "POST" && req.url.startsWith("/sdapi/v1/")) {
    let raw = ""; for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    globalThis.lastImageBody = { route: req.url, ...body, init_images: body.init_images?.map((x) => x.length) };
    if (/slow/.test(body.prompt)) await new Promise((r) => setTimeout(r, DELAY));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    return send(200, { images: Array(body.batch_count || 1).fill(png), parameters: {} });
  }
  if (req.url === "/last-image-body") return send(200, globalThis.lastImageBody || {});
  send(404, { error: "not found" });
}).listen(PORT, () => console.error(`mock LM Studio on ${PORT}`));
