/**
 * MCP Server Factory
 *
 * Builds the Lion Reader MCP server shared by both transports: the hosted
 * Streamable HTTP endpoint (`src/app/api/mcp/route.ts`) and the local stdio
 * server (`bin.ts`). Each transport authenticates (or configures) the acting
 * user its own way and passes it in here.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import { getTRPCErrorFromUnknown } from "@trpc/server";
import { db } from "@/server/db";
import { isClientError, reportUnexpectedError } from "@/server/errors";
import type { User } from "@/server/db/schema";
import { getTools, toMcpError } from "@/server/mcp/tools";
import { logger } from "@/lib/logger";

/**
 * Creates an MCP Server with the Lion Reader tools registered, acting as
 * `user`.
 *
 * The acting user is a property of the server (the authenticated request, or
 * the stdio process's configured user), never of a call: the advertised tool
 * schemas have no userId argument (they set additionalProperties: false, so
 * clients can't pass one), and each handler validates its args against its Zod
 * schema.
 */
export function createMcpServer(user: User): Server {
  const server = new Server(
    {
      name: "lion-reader",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = getTools();
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tools = getTools();
    const tool = tools.find((t) => t.name === name);

    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }

    let result: unknown;
    try {
      result = await tool.handler(db, user, args ?? {});
    } catch (error) {
      throw toolCallError(error, name, user.id);
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  });

  return server;
}

/**
 * What a failed tool call answers with. A failure that's our bug, not the
 * caller's (bad arguments, a missing entry), is reported to Sentry, since the
 * client only sees a generic message (#1266).
 */
export function toolCallError(error: unknown, tool: string, userId: string): McpError {
  // Argument validation (`parseArgs`) throws these.
  if (error instanceof McpError) {
    logger.info("MCP tool call rejected", { tool, userId, error: error.message });
    return error;
  }
  const trpcError = getTRPCErrorFromUnknown(error);
  if (isClientError(trpcError)) {
    logger.info("MCP tool call rejected", { tool, userId, error: trpcError.message });
  } else {
    reportUnexpectedError(trpcError, "MCP tool call failed", {
      tags: { mcpTool: tool },
      extra: { userId },
    });
  }
  return toMcpError(trpcError);
}
