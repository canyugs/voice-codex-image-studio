import { createServer } from "node:http";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const distDir = join(rootDir, "dist");
const generatedDir = join(rootDir, "data", "generated");

const loadLocalEnv = async () => {
  for (const filename of [".env.local", ".env"]) {
    try {
      const content = await readFile(join(rootDir, filename), "utf8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
          continue;
        }

        const index = trimmed.indexOf("=");
        const key = trimmed.slice(0, index).trim();
        const value = trimmed
          .slice(index + 1)
          .trim()
          .replace(/^['"]|['"]$/g, "");

        if (key && process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
    } catch {
      // Local env files are optional.
    }
  }
};

await loadLocalEnv();

const port = Number(process.env.PORT ?? 8791);

const textModel = process.env.OPENAI_TEXT_MODEL ?? "gpt-5.4-mini";
const imageModel = process.env.OPENAI_IMAGE_MODEL ?? "gpt-image-2";
const realtimeModel = process.env.OPENAI_REALTIME_MODEL ?? "gpt-realtime-2";

const mimeTypes = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};

const sendJson = (res, status, body) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
};

const readRequestBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const textFromResponse = (response) => {
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }

  const parts = [];
  for (const item of response.output ?? []) {
    for (const content of item.content ?? []) {
      if (content.type === "output_text" && content.text) {
        parts.push(content.text);
      }
    }
  }
  return parts.join("\n").trim();
};

const callOpenAI = async (path, body) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set");
  }

  const response = await fetch(`https://api.openai.com/v1${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload.error?.message ?? `OpenAI request failed: ${response.status}`;
    throw new Error(message);
  }
  return payload;
};

const createRealtimeCall = async (sdp) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set");
  }

  const response = await fetch(`https://api.openai.com/v1/realtime?model=${encodeURIComponent(realtimeModel)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/sdp",
      accept: "application/sdp",
    },
    body: sdp,
  });

  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  if (!response.ok) {
    let message = raw || `Realtime call failed: ${response.status}`;
    try {
      message = JSON.parse(raw).error?.message ?? message;
    } catch {
      // Keep the raw message.
    }
    throw new Error(message);
  }

  if (!contentType.includes("application/json")) {
    return raw;
  }

  const payload = JSON.parse(raw);
  const answerSdp = payload.sdp ?? payload.answer?.sdp ?? payload.call?.sdp ?? payload.call?.answer?.sdp;
  if (!answerSdp) {
    throw new Error("Realtime call response did not include an SDP answer");
  }
  return answerSdp;
};

const runTextAgent = async ({ role, instruction, transcript, context = "" }) => {
  const response = await callOpenAI("/responses", {
    model: textModel,
    input: [
      {
        role: "system",
        content:
          "You are one specialist in a multi-agent image-prompt workflow. Return concise Traditional Chinese output. Do not mention internal API details.",
      },
      {
        role: "user",
        content: [
          `Role: ${role}`,
          `User voice transcript: ${transcript}`,
          context ? `Prior context:\n${context}` : "",
          instruction,
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ],
  });

  return textFromResponse(response);
};

const generateImage = async (prompt, jobId) => {
  await mkdir(generatedDir, { recursive: true });
  const response = await callOpenAI("/images/generations", {
    model: imageModel,
    prompt,
    size: "1536x1024",
    output_format: "png",
    n: 1,
  });

  const b64 = response.data?.[0]?.b64_json;
  if (!b64) {
    throw new Error("Image generation response did not include b64_json");
  }

  const filename = `${jobId}.png`;
  await writeFile(join(generatedDir, filename), Buffer.from(b64, "base64"));
  return `/generated/${filename}`;
};

const runWorkflow = async (transcript, emit) => {
  const jobId = `job_${Date.now()}`;
  emit({ type: "job.started", jobId, transcript });

  const promptAgents = [
    {
      id: "composition",
      role: "Composition and camera specialist",
      instruction:
        "Strengthen the image prompt with composition, camera angle, subject hierarchy, foreground/midground/background, and framing. Return 2-4 concise bullets.",
    },
    {
      id: "style",
      role: "Lighting, color, and material specialist",
      instruction:
        "Strengthen the image prompt with lighting direction, color palette, texture, material, and mood. Return 2-4 concise bullets.",
    },
    {
      id: "constraints",
      role: "Prompt control and negative guidance specialist",
      instruction:
        "Add practical constraints and negative guidance that improve generation reliability. Return 2-4 concise bullets.",
    },
  ];

  for (const agent of promptAgents) {
    emit({ type: "agent.started", agentId: agent.id });
  }

  const promptOutputs = await Promise.all(
    promptAgents.map(async (agent) => ({
      ...agent,
      summary: await runTextAgent({ ...agent, transcript }),
    })),
  );

  for (const output of promptOutputs) {
    emit({ type: "agent.completed", agentId: output.id, summary: output.summary });
  }

  const promptContext = promptOutputs.map((output) => `${output.id}:\n${output.summary}`).join("\n\n");
  const reviewers = [
    {
      id: "quality-review",
      role: "Prompt quality reviewer",
      instruction:
        "Review the prompt suggestions for specificity, contradictions, and image-generation usefulness. Start with PASS or REVISE, then give concise notes.",
    },
    {
      id: "risk-review",
      role: "Safety, likeness, brand, and copyright reviewer",
      instruction:
        "Review for requests involving real people, protected characters, brand logos, or unsafe content. Start with PASS or REVISE, then give concise notes.",
    },
  ];

  for (const reviewer of reviewers) {
    emit({ type: "agent.started", agentId: reviewer.id });
    const summary = await runTextAgent({
      ...reviewer,
      transcript,
      context: promptContext,
    });
    emit({
      type: "review.completed",
      agentId: reviewer.id,
      verdict: summary.toLowerCase().includes("revise") || summary.includes("修正") ? "revise" : "pass",
      summary,
    });
  }

  emit({ type: "agent.started", agentId: "synthesizer" });
  const finalPrompt = await runTextAgent({
    role: "Final image prompt synthesizer",
    transcript,
    context: promptContext,
    instruction:
      "Merge the user transcript, prompt-agent suggestions, and reviewer notes into one final English prompt for gpt-image-2. Keep it specific and production-ready. Include negative guidance in the same prompt. Return only the final prompt.",
  });
  emit({ type: "prompt.final", prompt: finalPrompt });

  emit({ type: "image.generating" });
  const imageUrl = await generateImage(finalPrompt, jobId);
  emit({ type: "image.ready", imageUrl });
  emit({ type: "job.completed" });
};

const serveGenerated = async (req, res) => {
  const relative = decodeURIComponent(new URL(req.url, `http://${req.headers.host}`).pathname.replace("/generated/", ""));
  const filePath = normalize(join(generatedDir, relative));
  if (!filePath.startsWith(generatedDir)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  try {
    await stat(filePath);
    res.writeHead(200, { "content-type": mimeTypes[extname(filePath)] ?? "application/octet-stream" });
    createReadStream(filePath).pipe(res);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
};

const serveStatic = async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = normalize(join(distDir, pathname));

  if (!filePath.startsWith(distDir)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  try {
    await stat(filePath);
    res.writeHead(200, { "content-type": mimeTypes[extname(filePath)] ?? "application/octet-stream" });
    createReadStream(filePath).pipe(res);
  } catch {
    try {
      const indexHtml = await readFile(join(distDir, "index.html"));
      res.writeHead(200, { "content-type": "text/html" });
      res.end(indexHtml);
    } catch {
      sendJson(res, 404, { error: "Build output not found. Run npm run build first." });
    }
  }
};

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url?.startsWith("/api/health")) {
      sendJson(res, 200, {
        ok: true,
        hasOpenAIKey: Boolean(process.env.OPENAI_API_KEY),
        textModel,
        imageModel,
        realtimeModel,
      });
      return;
    }

    if (req.method === "POST" && req.url === "/api/realtime/connect") {
      const sdp = await readRequestBody(req);
      if (!sdp.trim()) {
        sendJson(res, 400, { error: "SDP offer is required" });
        return;
      }

      try {
        const answerSdp = await createRealtimeCall(sdp);
        res.writeHead(200, {
          "content-type": "application/sdp",
          "cache-control": "no-store",
        });
        res.end(answerSdp);
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : "Unknown realtime error" });
      }
      return;
    }

    if (req.method === "POST" && req.url === "/api/workflow") {
      const body = JSON.parse(await readRequestBody(req));
      const transcript = String(body.transcript ?? "").trim();
      if (!transcript) {
        sendJson(res, 400, { error: "transcript is required" });
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });

      const emit = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      try {
        await runWorkflow(transcript, emit);
      } catch (error) {
        emit({ type: "workflow.error", message: error instanceof Error ? error.message : "Unknown error" });
      } finally {
        res.end();
      }
      return;
    }

    if (req.method === "GET" && req.url?.startsWith("/generated/")) {
      await serveGenerated(req, res);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    await serveStatic(req, res);
  } catch (error) {
    sendJson(res, 500, { error: error instanceof Error ? error.message : "Unknown error" });
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`API/server listening on http://127.0.0.1:${port}`);
});
