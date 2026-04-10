import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PhoneApiClient, normalizeToolError } from "./phoneApiClient.js";

function ok(name: string, payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: `${name} succeeded`,
      },
      {
        type: "text" as const,
        text: JSON.stringify(payload),
      },
    ],
  };
}

function asToolError(error: unknown): never {
  const normalized = normalizeToolError(error);
  throw new Error(`${normalized.code}: ${normalized.message}`);
}

export function registerPhoneTools(server: McpServer, api: PhoneApiClient): void {
  server.registerTool(
    "phone.purchase.start",
    {
      title: "Start phone purchase",
      description: "Create Lightning invoice for a new API phone number rental.",
      inputSchema: {
        userId: z.string().uuid().optional(),
        refCode: z.string().max(64).optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.purchase.start", await api.startPurchase(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );

  server.registerTool(
    "phone.purchase.complete",
    {
      title: "Complete phone purchase",
      description: "Verify payment and finalize API phone number purchase.",
      inputSchema: {
        paymentHash: z.string().length(64),
        userId: z.string().uuid(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.purchase.complete", await api.completePurchase(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );

  server.registerTool(
    "phone.renew.start",
    {
      title: "Start phone renewal",
      description: "Create Lightning invoice to renew an API phone number.",
      inputSchema: {
        userId: z.string().uuid(),
        userSecret: z.string().uuid(),
        phoneNumber: z.string().min(8).max(16),
        refCode: z.string().max(64).optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.renew.start", await api.startRenewal(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );

  server.registerTool(
    "phone.renew.complete",
    {
      title: "Complete phone renewal",
      description: "Verify payment and finalize API phone number renewal.",
      inputSchema: {
        paymentHash: z.string().length(64),
        userId: z.string().uuid(),
        userSecret: z.string().uuid(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.renew.complete", await api.completeRenewal(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );

  server.registerTool(
    "phone.numbers.list",
    {
      title: "List phone numbers",
      description: "List all phone numbers for an API phone account.",
      inputSchema: {
        userId: z.string().uuid(),
        userSecret: z.string().uuid(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.numbers.list", await api.listNumbers(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );

  server.registerTool(
    "phone.messages.list",
    {
      title: "List phone messages",
      description: "Fetch SMS messages for an API phone number.",
      inputSchema: {
        userId: z.string().uuid(),
        userSecret: z.string().uuid(),
        phoneNumber: z.string().min(8).max(16),
        limit: z.number().int().positive().max(500).optional(),
        offset: z.number().int().nonnegative().optional(),
        markAsRead: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return ok("phone.messages.list", await api.listMessages(args));
      } catch (error) {
        asToolError(error);
      }
    },
  );
}
