import { z } from "zod";
import { McpServer } from "../mcp-server.js";
import { OpenCodeClient } from "../client.js";
import { createMessageId, readSessionMessages, waitForSessionIdle } from "../jobs.js";
import {
  toolResult,
  toolError,
  formatMessageResponse,
  analyzeMessageResponse,
  formatMessageList,
  applyModelDefaults,
  directoryParam,
} from "../helpers.js";

/** Switch the model a session uses (OpenCode 2.x selects models per session). */
export async function switchSessionModel(
  client: OpenCodeClient,
  sessionId: string,
  providerID: string,
  modelID: string,
  variant?: string,
  directory?: string,
): Promise<void> {
  await client.post(
    `/api/session/${encodeURIComponent(sessionId)}/model`,
    { model: { id: modelID, providerID, ...(variant ? { variant } : {}) } },
    { directory },
  );
}

export function registerMessageTools(
  server: McpServer,
  client: OpenCodeClient,
) {
  server.tool(
    "opencode_message_list",
    "List all messages in a session (newest first) with formatted output showing roles and content",
    {
      sessionId: z.string().describe("Session ID"),
      limit: z
        .number()
        .optional()
        .describe("Maximum number of messages to return"),
      directory: directoryParam,
    },
    async ({ sessionId, limit, directory }) => {
      try {
        const query: Record<string, string> = {};
        if (limit !== undefined) query.limit = String(limit);
        const messages = await client.get(
          `/api/session/${encodeURIComponent(sessionId)}/message`,
          query,
          directory,
        );
        return toolResult(formatMessageList(messages as unknown[]), false, { data: messages });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "opencode_message_get",
    "Get details of a specific message in a session",
    {
      sessionId: z.string().describe("Session ID"),
      messageId: z.string().describe("Message ID"),
      directory: directoryParam,
    },
    async ({ sessionId, messageId, directory }) => {
      try {
        const msg = await client.get(
          `/api/session/${encodeURIComponent(sessionId)}/message/${encodeURIComponent(messageId)}`,
          undefined,
          directory,
        );
        return toolResult(formatMessageResponse(msg), false, { data: msg });
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "opencode_message_send",
    "Send a prompt to a session and wait for the turn to finish. OpenCode 2.x prompts are queued in the session inbox; this tool waits for the run to complete and returns the assistant's answer.",
    {
      sessionId: z.string().describe("Session ID"),
      text: z.string().describe("The text message to send"),
      providerID: z
        .string()
        .optional()
        .describe("Provider ID (e.g. 'anthropic'); switches the session model when combined with modelID"),
      modelID: z
        .string()
        .optional()
        .describe("Model ID (e.g. 'claude-sonnet-4'); switches the session model when combined with providerID"),
      variant: z.string().optional().describe("Model variant (e.g. 'fast', 'smart')"),
      agent: z.string().optional().describe("Agent to use"),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .optional()
        .describe("How long to wait for the run to finish (default 300000 ms)"),
      directory: directoryParam,
    },
    async ({ sessionId, text, providerID, modelID, variant, agent, timeoutMs, directory }) => {
      try {
        const model = applyModelDefaults(providerID, modelID);
        if (model) {
          await switchSessionModel(client, sessionId, model.providerID, model.modelID, variant, directory);
        } else if (variant) {
          // No explicit model: read the session's current model and switch variant.
          const session = await client.get(`/api/session/${encodeURIComponent(sessionId)}`, undefined, directory).catch(() => null);
          const current = (session as Record<string, unknown> | null)?.model as Record<string, string> | undefined;
          if (current?.id && current?.providerID) {
            await switchSessionModel(client, sessionId, current.providerID, current.id, variant, directory);
          }
        }
        // 2.x prompts accept neither an agent nor a model; switch the session first.
        if (agent) {
          await client.post(`/api/session/${encodeURIComponent(sessionId)}/agent`, { agent }, { directory });
        }
        // delivery "queue" keeps this prompt a separate turn: the default
        // "steer" would merge it into a still-running turn.
        const submitted = await client.post(`/api/session/${encodeURIComponent(sessionId)}/prompt`, { text, delivery: "queue" }, { directory }) as Record<string, unknown>;
        const messageId = typeof submitted?.id === "string" ? submitted.id : undefined;

        // Wait for the session to become idle, then read the answer.
        const waitMs = timeoutMs ?? 300000;
        if (await waitForSessionIdle(client, sessionId, { timeoutMs: waitMs, directory })) {
          throw new Error(`Timed out after ${waitMs} ms waiting for the run to finish; it may still be running. Use opencode_wait({sessionId: "${sessionId}"${messageId ? `, messageId: "${messageId}"` : ""}}) to keep waiting.`);
        }

        const messages = await readSessionMessages(client, sessionId, directory, {}, { targetId: messageId });
        const targetIndex = messageId ? messages.findIndex((m) => m?.id === messageId) : -1;
        // An unseen turn is still queued; never fall back to an older answer.
        if (messageId && targetIndex < 0) {
          return toolResult(
            `Turn ${messageId} not found in the session history or still queued. Use opencode_wait({sessionId: "${sessionId}", messageId: "${messageId}"}) to keep waiting.`,
            true,
            { data: submitted },
          );
        }
        // The turn is everything after our user message, up to and including
        // the idle marker that closes it; a newer queued turn starts only
        // after that marker.
        const rest = targetIndex >= 0 ? messages.slice(targetIndex + 1) : [];
        const idleIndex = rest.findIndex((m) => m?.type === "idle");
        const turn = idleIndex >= 0 ? rest.slice(0, idleIndex + 1) : rest;
        const assistant = [...turn].reverse().find((m) => m?.type === "assistant");
        const idle = idleIndex >= 0 ? rest[idleIndex] : undefined;

        const response = assistant ?? submitted;
        const analysis = analyzeMessageResponse(response);
        const formatted = formatMessageResponse(response);
        const parts: string[] = [];
        if (formatted) parts.push(formatted);
        if (analysis.warning) {
          parts.push(`\n--- WARNING ---\n${analysis.warning}`);
        }
        if (idle?.outcome === "failed") {
          parts.push(`\n--- WARNING ---\nThe run failed${idle.error ? `: ${JSON.stringify(idle.error)}` : ""}.`);
        }
        return toolResult(
          parts.join("\n\n") || "Empty response.",
          analysis.hasError || idle?.outcome === "failed",
          { data: response },
        );
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "opencode_message_send_async",
    "Send a prompt asynchronously and return its messageId. Pass sessionId and messageId to opencode_wait to observe this exact turn.",
    {
      sessionId: z.string().describe("Session ID"),
      text: z.string().describe("The text message to send"),
      providerID: z
        .string()
        .optional()
        .describe("Provider ID (e.g. 'anthropic'); switches the session model when combined with modelID"),
      modelID: z
        .string()
        .optional()
        .describe("Model ID (e.g. 'claude-sonnet-4'); switches the session model when combined with providerID"),
      variant: z.string().optional().describe("Model variant (e.g. 'fast', 'smart')"),
      agent: z.string().optional().describe("Agent to use"),
      directory: directoryParam,
    },
    async ({ sessionId, text, providerID, modelID, variant, agent, directory }) => {
      const messageId = createMessageId();
      try {
        const model = applyModelDefaults(providerID, modelID);
        if (model) {
          await switchSessionModel(client, sessionId, model.providerID, model.modelID, variant, directory);
        } else if (variant) {
          const session = await client.get(`/api/session/${encodeURIComponent(sessionId)}`, undefined, directory).catch(() => null);
          const current = (session as Record<string, unknown> | null)?.model as Record<string, string> | undefined;
          if (current?.id && current?.providerID) {
            await switchSessionModel(client, sessionId, current.providerID, current.id, variant, directory);
          }
        }
        // 2.x prompts accept neither an agent nor a model; switch the session first.
        if (agent) {
          await client.post(`/api/session/${encodeURIComponent(sessionId)}/agent`, { agent }, { directory });
        }
        // delivery "queue" keeps this prompt a separate turn: the default
        // "steer" would merge it into a still-running turn.
        await client.post(`/api/session/${encodeURIComponent(sessionId)}/prompt`, { id: messageId, text, delivery: "queue" }, { directory });
        return toolResult(
          `Message sent asynchronously. Use opencode_wait({sessionId: "${sessionId}", messageId: "${messageId}"}) to observe this exact turn.`,
          false,
          { data: { sessionId, messageId, status: "submitted" } },
        );
      } catch (e) {
        return { ...toolError(e), structuredContent: { data: { sessionId, messageId } } };
      }
    },
  );

  server.tool(
    "opencode_command_execute",
    "Execute a slash command in a session (e.g. /init, /review)",
    {
      sessionId: z.string().describe("Session ID"),
      command: z
        .string()
        .describe("The slash command to execute (e.g. 'init', 'review')"),
      arguments: z
        .string()
        .optional()
        .describe("Arguments for the command (sent as the command text)"),
      directory: directoryParam,
    },
    async ({ sessionId, command, arguments: args, directory }) => {
      try {
        const body: Record<string, unknown> = { name: command, text: args ?? "" };
        const result = await client.post(
          `/api/session/${encodeURIComponent(sessionId)}/command`,
          body,
          { directory },
        );
        if (result !== undefined && result !== null && result !== "") {
          return toolResult(formatMessageResponse(result), false, { data: result });
        }
        // The server answers 204 and returns no invocation id (upstream anomalyco/opencode#49690).
        return toolResult(
          `Command /${command} submitted. Its result cannot be matched to this call yet because OpenCode returns no invocation id. ` +
            `Read the session messages with opencode_conversation({sessionId: "${sessionId}"}) to see the outcome.`,
          false,
          { data: { sessionId, command, status: "submitted" } },
        );
      } catch (e) {
        return toolError(e);
      }
    },
  );

  server.tool(
    "opencode_shell_execute",
    "Run a shell command through the opencode session",
    {
      sessionId: z.string().describe("Session ID"),
      command: z.string().describe("Shell command to execute"),
      directory: directoryParam,
    },
    async ({ sessionId, command, directory }) => {
      try {
        // The server answers 204 with no body, so send our own id to identify this run in the session messages.
        const id = createMessageId();
        await client.post(
          `/api/session/${encodeURIComponent(sessionId)}/shell`,
          { id, command },
          { directory },
        );
        return toolResult(
          `Shell command submitted (id: ${id}). Read the session messages with opencode_conversation({sessionId: "${sessionId}"}) to see its output.`,
          false,
          { data: { sessionId, id, status: "submitted" } },
        );
      } catch (e) {
        return toolError(e);
      }
    },
  );
}
