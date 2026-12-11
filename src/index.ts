import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyError } from "fastify";
import { config } from "./config.js";
import { db, getSetting, pruneLogs } from "./db.js";
import { registerGateway } from "./routes/gateway.js";
import { registerAdmin } from "./routes/admin.js";

const PUBLIC_DIR = path.join(process.cwd(), "public");

function readPublic(name: string): string | null {
  try {
    return fs.readFileSync(path.join(PUBLIC_DIR, name), "utf8");
  } catch {
    return null;
  }
}

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  bodyLimit: 32 * 1024 * 1024,
  trustProxy: true,
  disableRequestLogging: true,
});

// Narrow CORS: browser clients (Open WebUI, LibreChat, ...) call the gateway from
// another origin. Admin routes are same-origin and unaffected.
app.addHook("onRequest", async (request, reply) => {
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin) {
    reply.header("access-control-allow-origin", origin);
    reply.header("access-control-allow-credentials", "true");
    reply.header("vary", "origin");
  }
  if (request.method === "OPTIONS") {
    reply
      .code(204)
      .header("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS")
      .header(
        "access-control-allow-headers",
        "Authorization, Content-Type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, x-admin-token, openai-beta",
      )
      .header("access-control-max-age", "86400")
      .send();
  }
});

app.get("/public/info", async () => {
  const map: Record<string, string> = {
    site_name: "MargyGate",
    site_tagline: "Панель управления шлюзом",
    accent: "#5b8cff",
    support_url: "",
  };
  for (const key of Object.keys(map)) {
    const saved = getSetting(key);
    if (saved !== null) map[key] = saved;
  }
  return {
    siteName: map["site_name"],
    tagline: map["site_tagline"],
    accent: map["accent"],
    support: map["support_url"],
  };
});

app.get("/healthz", async () => ({
  ok: true,
  models: (db.prepare("SELECT COUNT(*) AS n FROM models WHERE enabled = 1").get() as { n: number }).n,
  keys: (db.prepare("SELECT COUNT(*) AS n FROM provider_keys WHERE enabled = 1").get() as { n: number }).n,
}));

app.get("/", async (_request, reply) => {
  reply.redirect("/admin");
});

app.get("/admin", async (_request, reply) => {
  const html = readPublic("admin.html");
  if (!html) {
    reply.code(500).type("text/plain").send("public/admin.html is missing next to the app.");
    return;
  }
  reply.type("text/html; charset=utf-8").send(html);
});

app.get("/admin/app.js", async (_request, reply) => {
  const js = readPublic("app.js");
  if (!js) {
    reply.code(404).type("text/plain").send("missing");
    return;
  }
  reply.type("application/javascript; charset=utf-8").header("cache-control", "no-cache").send(js);
});

app.get("/admin/app.css", async (_request, reply) => {
  const css = readPublic("app.css");
  if (!css) {
    reply.code(404).type("text/plain").send("missing");
    return;
  }
  reply.type("text/css; charset=utf-8").header("cache-control", "no-cache").send(css);
});

registerGateway(app);
registerAdmin(app);

app.setNotFoundHandler(async (request, reply) => {
  reply.code(404).send({
    error: {
      message: `No route for ${request.method} ${request.url.split("?")[0]}.`,
      type: "invalid_request_error",
    },
  });
});

app.setErrorHandler(async (error: FastifyError, request, reply) => {
  request.log.error({ err: error }, "request failed");
  const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
  reply.code(status).send({
    error: { message: status >= 500 ? "Internal gateway error." : error.message, type: "api_error" },
  });
});

const removed = pruneLogs();
if (removed > 0) app.log.info({ removed }, "pruned old request logs");
const pruneTimer = setInterval(() => {
  const n = pruneLogs();
  if (n > 0) app.log.info({ n }, "pruned old request logs");
}, 6 * 3600_000);
pruneTimer.unref();

await app.listen({ port: config.port, host: config.host });
app.log.info(
  { publicUrl: config.publicBaseUrl, dataDir: config.dataDir },
  "MargyGate is up - panel at /admin",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    app.log.info({ signal }, "shutting down");
    await app.close();
    process.exit(0);
  });
}
