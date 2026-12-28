import type { JsonRpcOutcome, JsonRpcRequest } from './json-rpc.ts';
import { isRecord } from './json-rpc.ts';
import { callConsoleRoute, callDirectTool } from './mcp-console-route.ts';
import { CONSOLE_TOOLS, type ConsoleTool } from './mcp-console-tools.ts';
import { USAGE_TOOLS } from './mcp-usage-tools.ts';
import { BUCKET_POLICY_TOOLS } from './mcp-bucket-policy-tools.ts';
import { MEMBER_TOOLS } from './mcp-member-tools.ts';
import { checkToolArguments } from './mcp-tool-schema.ts';
import type { AuthenticatedEvent } from '../user-context.ts';

/** Newest first; the first is offered when the client asks for one we do not speak. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const ALL_TOOLS = [...CONSOLE_TOOLS, ...USAGE_TOOLS, ...BUCKET_POLICY_TOOLS, ...MEMBER_TOOLS];
const TOOLS = ALL_TOOLS.map((tool) => tool.definition);

/** The MCP request, which carries who is asking and when it must give up. */
export interface McpRequestContext {
  event: AuthenticatedEvent;
}

function buildToolResult(payload: unknown, isError = false) {
  return {
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      ...(isError ? { isError } : { structuredContent: payload }),
    },
  };
}

/** Runs a tool's console route as the caller, so the tool answers as the console would. */
async function callConsoleTool(tool: ConsoleTool, { event }: McpRequestContext, args: unknown) {
  const parsed = checkToolArguments(args, tool.definition.inputSchema);
  // A tool error rather than Invalid params, so the model can correct the call.
  const problem = 'problem' in parsed ? parsed.problem : tool.findProblem?.(parsed.args);
  if ('problem' in parsed || problem !== undefined) {
    return buildToolResult({ message: `Invalid arguments: ${problem}` }, true);
  }
  const { statusCode, headers, body } =
    'run' in tool
      ? await callDirectTool(event, (caller) => tool.run(caller, parsed.args))
      : await callConsoleRoute(event, tool.toRouteCall(parsed.args));
  // A tool error rather than a JSON-RPC error, so the model reads a refusal or
  // an outage instead of the client reporting a broken server.
  if (statusCode >= 300) {
    // The route's whole body, as the console reads it: a write that fails part
    // way names what it already changed.
    const hasMessage = isRecord(body) && typeof body.message === 'string';
    return buildToolResult(
      hasMessage ? body : { message: `Fil One answered ${statusCode}.` },
      true,
    );
  }
  return buildToolResult(tool.toResult ? tool.toResult(body, parsed.args, headers) : body);
}

/** Answer one MCP request. Notifications expect no reply and never reach here. */
export async function dispatchMcpRequest(
  request: JsonRpcRequest,
  context: McpRequestContext,
): Promise<JsonRpcOutcome> {
  const params = request.params ?? {};
  switch (request.method) {
    case 'initialize': {
      const requested = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.find((v) => v === requested);
      return {
        result: {
          protocolVersion: protocolVersion ?? SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'fil-one', version: '0.1.0' },
        },
      };
    }
    case 'ping':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: TOOLS } };
    case 'tools/call': {
      const tool = ALL_TOOLS.find((candidate) => candidate.definition.name === params.name);
      if (tool) return callConsoleTool(tool, context, params.arguments);
      return { error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } };
    }
    default:
      return { error: { code: -32601, message: `Method not found: ${request.method}` } };
  }
}
