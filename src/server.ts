import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { createHmacMiddleware } from "./auth.js";
import { loadConfig } from "./config.js";
import { PhoneApiClient } from "./phoneApiClient.js";
import { createSecurityStore } from "./securityStore.js";
import { registerPhoneTools } from "./tools.js";

const config = loadConfig();
const securityStore = createSecurityStore(config.redisUrl);
const phoneApiClient = new PhoneApiClient(config);

function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "nadanada-phone-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        logging: {},
      },
    },
  );

  registerPhoneTools(server, phoneApiClient);
  return server;
}

async function handleMcpPost(req: Request, res: Response): Promise<void> {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("[mcp] POST error", error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  } finally {
    await transport.close();
    await server.close();
  }
}

function handleMethodNotAllowed(_req: Request, res: Response): void {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
}

const app = createMcpExpressApp({
  host: config.host,
});

app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true });
});

if (config.authMode === "hmac") {
  app.post("/mcp", createHmacMiddleware(config, securityStore), (req, res) => {
    handleMcpPost(req, res).catch((error) => {
      console.error("[mcp] unexpected error", error);
    });
  });
} else {
  app.post("/mcp", (req, res) => {
    handleMcpPost(req, res).catch((error) => {
      console.error("[mcp] unexpected error", error);
    });
  });
}

app.get("/mcp", handleMethodNotAllowed);
app.delete("/mcp", handleMethodNotAllowed);

app.listen(config.port, config.host, () => {
  console.log(
    `[phone-mcp] listening on http://${config.host}:${config.port} authMode=${config.authMode} clients=${config.clients.size}`,
  );
});
