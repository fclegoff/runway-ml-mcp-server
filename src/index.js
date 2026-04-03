import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const RUNWAY_API_BASE = "https://api.dev.runwayml.com/v1";
const RUNWAY_VERSION = "2024-11-06";
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_ATTEMPTS = 60;

const RUNWAY_API_KEY = process.env.RUNWAY_API_KEY;
if (!RUNWAY_API_KEY) {
  console.error("Erreur : RUNWAY_API_KEY manquante");
  process.exit(1);
}

async function runwayFetch(path, method, body) {
  const res = await fetch(RUNWAY_API_BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + RUNWAY_API_KEY,
      "Content-Type": "application/json",
      "X-Runway-Version": RUNWAY_VERSION,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    let msg = "HTTP " + res.status;
    try { const e = await res.json(); msg = e.message || e.error || msg; } catch {}
    throw new Error("Runway API : " + msg);
  }
  return res.json();
}

async function pollTask(taskId) {
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const task = await runwayFetch("/tasks/" + taskId, "GET");
    if (task.status === "SUCCEEDED" || task.status === "FAILED") return task;
  }
  throw new Error("Timeout: task " + taskId);
}

function createMcpServer() {
  const server = new McpServer({ name: "runway-ml-mcp-server", version: "1.0.0" });

  server.registerTool("runway_text_to_image", {
    title: "Generer une image depuis un prompt",
    description: "Genere une image via Runway ML Gen-4. Retourne l URL de l image generee.",
    inputSchema: z.object({
      prompt: z.string().min(1).max(1000).describe("Description de l image"),
      width: z.number().int().min(256).max(1920).default(1024).describe("Largeur en pixels"),
      height: z.number().int().min(256).max(1920).default(1024).describe("Hauteur en pixels"),
      model: z.enum(["gen4_image", "gen4_image_ultra"]).default("gen4_image").describe("Modele Runway"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ prompt, width, height, model }) => {
    const task = await runwayFetch("/text_to_image", "POST", { model, promptText: prompt, width, height });
    const result = await pollTask(task.id);
    const output = { task_id: result.id, status: result.status, image_url: result.output?.[0] || null, error: result.error || null };
    return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output };
  });

  server.registerTool("runway_image_to_video", {
    title: "Animer une image en video",
    description: "Genere une video Gen-4 Turbo depuis une image source et un prompt de mouvement.",
    inputSchema: z.object({
      image_url: z.string().url().describe("URL publique de l image source"),
      prompt: z.string().min(1).max(1000).describe("Description du mouvement"),
      duration: z.number().int().refine((v) => v === 5 || v === 10).default(5).describe("Duree: 5 ou 10 secondes"),
      ratio: z.enum(["1280:720", "720:1280", "1104:832", "832:1104"]).default("1280:720").describe("Format video"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ image_url, prompt, duration, ratio }) => {
    const task = await runwayFetch("/image_to_video", "POST", { model: "gen4_turbo", promptImage: image_url, promptText: prompt, duration, ratio });
    const result = await pollTask(task.id);
    const output = { task_id: result.id, status: result.status, video_url: result.output?.[0] || null, error: result.error || null };
    return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output };
  });

  server.registerTool("runway_get_task", {
    title: "Statut d une tache Runway",
    description: "Recupere le statut et le resultat d une tache Runway ML par son ID.",
    inputSchema: z.object({ task_id: z.string().min(1).describe("ID de la tache") }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ task_id }) => {
    const task = await runwayFetch("/tasks/" + task_id, "GET");
    const output = { id: task.id, status: task.status, output: task.output || [], error: task.error || null };
    return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output };
  });

  return server;
}

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.json({ status: "ok", name: "runway-ml-mcp-server", version: "1.0.0" });
});

app.post("/mcp", async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => transport.close());
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
  }
});

const PORT = parseInt(process.env.PORT || "3000");
app.listen(PORT, () => {
  console.log("Runway ML MCP server running on port " + PORT);
});