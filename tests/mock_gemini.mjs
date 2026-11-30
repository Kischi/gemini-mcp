// Fake Gemini Interactions API.
// Image requests (response_format.type = image) return a tiny JPEG; text requests return a text answer,
// with a url_citation when the google_search tool is on. Requests whose text contains "slow" wait DELAY ms.
import http from "node:http";
const DELAY = Number(process.env.DELAY || 3000);
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
http.createServer(async (req, res) => {
  let b = ""; for await (const c of req) b += c;
  if (req.headers["x-goog-api-key"] !== "fake") { res.writeHead(401); return res.end("bad key"); }
  const body = JSON.parse(b || "{}");
  const isImage = body.response_format?.type === "image";
  const slow = /slow/.test(JSON.stringify(body.input || ""));
  const search = (body.tools || []).some((t) => t.type === "google_search");
  const out = isImage
    ? [{ type: "text", text: "here you go" }, { type: "image", mime_type: "image/jpeg", data: JPEG }]
    : [{
        type: "text",
        text: `mock answer from ${body.model}` + (body.previous_interaction_id ? ` (following ${body.previous_interaction_id})` : ""),
        annotations: search ? [{ type: "url_citation", url: "https://example.com/a", title: "Example A", start_index: 0, end_index: 4 }] : [],
      }];
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: isImage ? "v1_mock" : "v1_mock_text", status: "completed", steps: [
      { type: "user_input", content: [{ type: "text", text: "x" }] },
      ...(search ? [{ type: "google_search_call", arguments: { queries: ["x"] } }, { type: "google_search_result", call_id: "1", result: [] }] : []),
      { type: "thought", summary: [{ type: "text", text: "private reasoning" }] },
      { type: "model_output", content: out },
    ] }));
  }, slow ? DELAY : 100);
}).listen(9555);
