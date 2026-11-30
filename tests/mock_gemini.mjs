// Fake Gemini Interactions API: returns a tiny JPEG after DELAY ms
import http from "node:http";
const DELAY = Number(process.env.DELAY || 3000);
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
http.createServer(async (req, res) => {
  let b = ""; for await (const c of req) b += c;
  if (req.headers["x-goog-api-key"] !== "fake") { res.writeHead(401); return res.end("bad key"); }
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "v1_mock", status: "completed", steps: [
      { type: "user_input", content: [{ type: "text", text: "x" }] },
      { type: "model_output", content: [{ type: "text", text: "here you go" }, { type: "image", mime_type: "image/jpeg", data: JPEG }] },
    ] }));
  }, DELAY);
}).listen(9555);
