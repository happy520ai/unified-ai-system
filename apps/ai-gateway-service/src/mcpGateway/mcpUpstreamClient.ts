// Minimal MCP client transports for upstream MCP servers (reverse governance).
//
// Implements just the protocol surface the gateway needs — initialize,
// tools/list, tools/call — over Streamable HTTP and stdio. No new
// dependencies: HTTP egress goes through the shared connection pool and the
// outbound URL policy; stdio spawns the operator-configured command.

import { spawn } from "node:child_process";
import { gatewayReportedVersion } from "../version.ts";
import { fetchWithAgent } from "../http/connectionPool.js";
import { resolveSafeOutboundUrl } from "../security/outboundUrlPolicy.ts";
import { createRestrictedChildEnvironment } from "../security/childProcessEnvironmentPolicy.ts";
import { throwIfExecutionAborted } from "@unified-ai-system/shared-utils";

export interface McpUpstreamHttpConfig {
  transport: "http";
  id: string;
  url: string;
  headers?: Record<string, string>;
}

export interface McpUpstreamStdioConfig {
  transport: "stdio";
  id: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type McpUpstreamConfig = McpUpstreamHttpConfig | McpUpstreamStdioConfig;

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpCallResult {
  content?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

const JSONRPC_VERSION = "2.0";
export const PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_CHARS = 1_000_000;
const MAX_STDIO_BUFFER_CHARS = 1_000_000;
const MAX_TOOL_LIST_PAGES = 20;
const MAX_TOOL_LIST_TOOLS = 2_000;

// Both transports enumerate the same way, so they share one walk: a server may answer
// tools/list with nextCursor, and stopping at page one would govern an incomplete surface -
// tools nobody asked for are neither allowed nor denied, and a call that cannot be routed is
// also a call that never reaches the audit log.
//
// Truncation is raised rather than returned as a short list. A caller cannot tell "this
// upstream has three tools" from "this upstream has more and we stopped looking", and the
// gateway's whole claim is that the second case is visible.
// Records the revision verbatim as the server named it. Whether that counts as an answer is
// decided once, where it is reported, rather than twice in two layers that cannot see each other.
function answeredRevision(result: unknown): string | undefined {
  const value = (result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  return typeof value === "string" ? value : undefined;
}

function summarizeRpcError(error: unknown): string {
  if (!error || typeof error !== "object") return "without a classified error code";
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number" && Number.isSafeInteger(code)) return `with upstream error code ${code}`;
  return "without a classified error code";
}

async function collectUpstreamTools(
  label: string,
  fetchPage: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
  hints?: { ttlMs?: number; cacheScope?: string },
): Promise<McpToolDescriptor[]> {
  const seen = new Map<string, McpToolDescriptor>();
  let cursor: string | undefined;
  for (let page = 1; page <= MAX_TOOL_LIST_PAGES; page += 1) {
    const response = await fetchPage(cursor === undefined ? {} : { cursor });
    if (response.error) {
      throw new Error(`${label} tools/list failed ${summarizeRpcError(response.error)}.`);
    }
    const result = response.result as { tools?: unknown; nextCursor?: unknown; ttlMs?: unknown; cacheScope?: unknown } | undefined;
    if (page === 1 && hints) {
      if (typeof result?.ttlMs === "number" && Number.isFinite(result.ttlMs)) hints.ttlMs = result.ttlMs;
      if (typeof result?.cacheScope === "string") hints.cacheScope = result.cacheScope;
    }
    if (Array.isArray(result?.tools)) {
      for (const tool of result.tools) {
        if (!tool || typeof tool !== "object") continue;
        const name = String((tool as { name?: unknown }).name ?? "");
        if (!seen.has(name)) seen.set(name, tool as McpToolDescriptor);
      }
    }
    if (seen.size > MAX_TOOL_LIST_TOOLS) {
      throw new Error(`${label} tools/list exceeded ${MAX_TOOL_LIST_TOOLS} tools across ${page} page(s).`);
    }
    const next = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
    if (next === undefined) return [...seen.values()];
    if (next === cursor) {
      throw new Error(`${label} repeated the same tools/list cursor, so enumeration cannot finish.`);
    }
    cursor = next;
  }
  throw new Error(
    `${label} tools/list still returned a cursor after ${MAX_TOOL_LIST_PAGES} pages; `
    + "refusing to treat a partial enumeration as complete.",
  );
}

let nextRequestId = 1;

function createRequest(method: string, params?: Record<string, unknown>) {
  return { jsonrpc: JSONRPC_VERSION, id: nextRequestId++, method, ...(params ? { params } : {}) };
}

function extractMessage(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Parse a Streamable HTTP body: single JSON or text/event-stream frames. */
function parseHttpMessages(bodyText: string): Array<Record<string, unknown>> {
  const contentTypeIndependent = bodyText.trimStart();
  if (contentTypeIndependent.startsWith("{")) {
    const message = extractMessage(bodyText);
    return message ? [message] : [];
  }
  const messages: Array<Record<string, unknown>> = [];
  for (const frame of contentTypeIndependent.split(/\r?\n\r?\n/)) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const message = extractMessage(line.slice(5).trim());
      if (message) messages.push(message);
    }
  }
  return messages;
}

export function createHttpMcpUpstream(config: McpUpstreamHttpConfig, options: {
  fetchImpl?: (url: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number; headers: Record<string, string>; text: () => Promise<string> }>;
  timeoutMs?: number;
} = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? null;
  let sessionId: string | null = null;
  let initialized = false;
  let negotiatedRevision: string | undefined;
  let listHints: { ttlMs?: number; cacheScope?: string } | undefined;

  async function post(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    { allowEmptyResponse = false }: { allowEmptyResponse?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    throwIfExecutionAborted(signal);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`MCP upstream ${config.id} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    try {
      const destination = await resolveSafeOutboundUrl(config.url);
      const effectiveSignal = signal
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal;
      const init = {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(config.headers ?? {}),
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          // The revision the upstream named in its own answer, not the one we asked for. Placed
          // after config.headers on purpose: an operator pin cannot outvote the server's reply,
          // and a header claiming a revision the upstream rejected is what the spec says to refuse.
          ...(negotiatedRevision ? { "mcp-protocol-version": negotiatedRevision } : {}),
        },
        body: JSON.stringify(body),
        signal: effectiveSignal,
      };
      const response = fetchImpl
        ? await fetchImpl(destination.url, init)
        : await fetchWithAgent(destination.url, {
            ...init,
            maxResponseBytes: MAX_RESPONSE_CHARS + 1,
          });
      const sessionHeader = response.headers?.["mcp-session-id"];
      if (typeof sessionHeader === "string" && sessionHeader) {
        sessionId = sessionHeader;
      }
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`MCP upstream ${config.id} returned HTTP ${response.status}.`);
        (error as Error & { code?: string }).code = `MCP_UPSTREAM_HTTP_${response.status}`;
        throw error;
      }
      if (text.length > MAX_RESPONSE_CHARS) {
        throw new Error(`MCP upstream ${config.id} response exceeds the size limit.`);
      }
      const messages = parseHttpMessages(text);
      const match = body.id === undefined
        ? messages[messages.length - 1]
        : messages.find((message) => message.id === body.id);
      if (!match) {
        if (allowEmptyResponse && body.id === undefined) return {};
        throw new Error(`MCP upstream ${config.id} returned no JSON-RPC message.`);
      }
      return match;
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureInitialized(signal?: AbortSignal) {
    if (initialized) return;
    const response = await post(createRequest("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "unified-ai-gateway", version: gatewayReportedVersion() },
    }), signal);
    if (response.error) {
      throw new Error(`MCP upstream ${config.id} initialize failed ${summarizeRpcError(response.error)}.`);
    }
    // The answer is not decoration: it decides whether MCP-Session-Id and streaming refusals are
    // part of the contract. A server may name a revision other than the one we asked for, and a
    // gateway that drops that value cannot tell its callers which protocol it is actually on.
    negotiatedRevision = answeredRevision(response.result);
    await post({ jsonrpc: JSONRPC_VERSION, method: "notifications/initialized" }, signal, { allowEmptyResponse: true });
    initialized = true;
  }

  return {
    id: config.id,
    transport: "http" as const,
    protocolVersion: () => negotiatedRevision,
    cacheHints: () => listHints,
    async listTools(): Promise<McpToolDescriptor[]> {
      await ensureInitialized();
      const collected: { ttlMs?: number; cacheScope?: string } = {};
      const tools = await collectUpstreamTools(`MCP upstream ${config.id}`, (params) => post(createRequest("tools/list", params)), collected);
      listHints = Object.keys(collected).length > 0 ? collected : undefined;
      return tools;
    },
    async callTool(
      name: string,
      args: Record<string, unknown>,
      execution: { signal?: AbortSignal } = {},
    ): Promise<McpCallResult> {
      await ensureInitialized(execution.signal);
      throwIfExecutionAborted(execution.signal);
      const response = await post(createRequest("tools/call", { name, arguments: args }), execution.signal);
      if (response.error) {
        throw new Error(`MCP upstream ${config.id} tools/call failed ${summarizeRpcError(response.error)}.`);
      }
      return (response.result ?? {}) as McpCallResult;
    },
    async close() {
      sessionId = null;
      initialized = false;
    },
  };
}

export function createStdioMcpUpstream(config: McpUpstreamStdioConfig, options: { timeoutMs?: number } = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let child: ReturnType<typeof spawn> | null = null;
  let buffer = "";
  let initialized = false;
  let negotiatedRevision: string | undefined;
  let listHints: { ttlMs?: number; cacheScope?: string } | undefined;
  const pending = new Map<number, { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }>();

  function ensureChild() {
    if (child) return child;
    // stdio 上游由运维通过受信环境配置（与 MCP 宿主配置同级信任），不接受请求输入。
    const spawned = spawn(config.command, config.args ?? [], {
      cwd: config.cwd,
      env: createRestrictedChildEnvironment(process.env, config.env ?? {}),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    spawned.stdout.setEncoding("utf8");
    spawned.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_STDIO_BUFFER_CHARS) {
        const error = new Error(`MCP stdio upstream ${config.id} exceeded the stdout buffer limit.`);
        (error as Error & { code?: string }).code = "MCP_STDIO_RESPONSE_TOO_LARGE";
        buffer = "";
        rejectAllPending(error);
        spawned.kill("SIGTERM");
        child = null;
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          const message = extractMessage(line);
          const id = Number(message?.id);
          const pendingRequest = Number.isFinite(id) ? pending.get(id) : null;
          if (pendingRequest) {
            pending.delete(id);
            pendingRequest.resolve(message!);
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });
    // Drain stderr so a noisy upstream cannot deadlock on a full pipe. Error
    // contents are intentionally not retained because they may contain secrets.
    spawned.stderr.on("data", () => {});
    // A write landing in the window between a child's death and its close event
    // would EPIPE on the stdin stream; an unhandled stream error throws and
    // crashes the gateway instead of failing the one request (#273). Treat it
    // as the upstream dying: reject in-flight calls and let the next request
    // respawn. The stream error's own text is dropped, not retained or logged.
    spawned.stdin.on("error", () => {
      rejectAllPending(new Error(`MCP stdio upstream ${config.id} stdin pipe failed.`));
      child = null;
      initialized = false;
    });
    spawned.on("error", () => {
      rejectAllPending(new Error(`MCP stdio upstream ${config.id} failed to start.`));
      child = null;
    });
    spawned.on("close", () => {
      rejectAllPending(new Error(`MCP stdio upstream ${config.id} exited unexpectedly.`));
      child = null;
      initialized = false;
    });
    child = spawned;
    return spawned;
  }

  function rejectAllPending(error: Error) {
    for (const [, request] of pending) request.reject(error);
    pending.clear();
  }

  function send(body: Record<string, unknown>) {
    const spawned = ensureChild();
    spawned.stdin!.write(`${JSON.stringify(body)}\n`);
  }

  function request(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      throwIfExecutionAborted(signal);
    } catch (error) {
      return Promise.reject(error);
    }
    const message = createRequest(method, params);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        pending.delete(Number(message.id));
      };
      const settleReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const onAbort = () => settleReject(signal?.reason ?? new Error("MCP stdio request aborted."));
      const timer = setTimeout(() => {
        settleReject(new Error(`MCP stdio upstream ${config.id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pending.set(Number(message.id), {
        resolve: (response) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(response);
        },
        reject: settleReject,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        throwIfExecutionAborted(signal);
        send(message);
      } catch (error) {
        settleReject(error);
      }
    });
  }

  async function ensureInitialized(signal?: AbortSignal) {
    if (initialized) return;
    const response = await request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "unified-ai-gateway", version: gatewayReportedVersion() },
    }, signal);
    if (response.error) {
      throw new Error(`MCP stdio upstream ${config.id} initialize failed ${summarizeRpcError(response.error)}.`);
    }
    negotiatedRevision = answeredRevision(response.result);
    send({ jsonrpc: JSONRPC_VERSION, method: "notifications/initialized" });
    initialized = true;
  }

  return {
    id: config.id,
    transport: "stdio" as const,
    protocolVersion: () => negotiatedRevision,
    cacheHints: () => listHints,
    async listTools(): Promise<McpToolDescriptor[]> {
      await ensureInitialized();
      const collected: { ttlMs?: number; cacheScope?: string } = {};
      const tools = await collectUpstreamTools(`MCP stdio upstream ${config.id}`, (params) => request("tools/list", params), collected);
      listHints = Object.keys(collected).length > 0 ? collected : undefined;
      return tools;
    },
    async callTool(
      name: string,
      args: Record<string, unknown>,
      execution: { signal?: AbortSignal } = {},
    ): Promise<McpCallResult> {
      await ensureInitialized(execution.signal);
      throwIfExecutionAborted(execution.signal);
      const response = await request("tools/call", { name, arguments: args }, execution.signal);
      if (response.error) {
        throw new Error(`MCP stdio upstream ${config.id} tools/call failed ${summarizeRpcError(response.error)}.`);
      }
      return (response.result ?? {}) as McpCallResult;
    },
    async close() {
      rejectAllPending(new Error(`MCP stdio upstream ${config.id} closed by the gateway.`));
      initialized = false;
      if (child) {
        child.kill("SIGTERM");
        child = null;
      }
    },
  };
}

export type McpUpstreamClient = ReturnType<typeof createHttpMcpUpstream> | ReturnType<typeof createStdioMcpUpstream>;

export function createMcpUpstreamFromConfig(
  config: McpUpstreamConfig,
  options: Parameters<typeof createHttpMcpUpstream>[1] & Parameters<typeof createStdioMcpUpstream>[1] = {},
): McpUpstreamClient {
  if (config.transport === "stdio") return createStdioMcpUpstream(config, options);
  return createHttpMcpUpstream(config, options);
}
