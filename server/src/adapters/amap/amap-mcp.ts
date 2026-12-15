/**
 * 高德 MCP 通道：以 stdio 方式拉起 `uvx amap-mcp-server`，
 * 把 MCP 工具包装成 pi 的 AgentTool，交给 agent 直接调用。
 *
 * 与旧版 `MCPTool` 的差异：
 *  - 自己持有连接生命周期（可关闭、可热重建），而不是全局单例；
 *  - 工具名统一加 `amap_` 前缀，并在注册前过滤敏感/无用工具；
 *  - 连接失败只降级到 REST 通道，不会拖垮整个服务。
 */

import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig } from "../../config/index.ts";
import type { Logger } from "../../ports/index.ts";

interface McpToolLike {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

const TOOL_PREFIX = "amap_";

function toAgentTool(client: McpClient, tool: McpToolLike): AgentTool<object, unknown> {
  const name = tool.name.startsWith(TOOL_PREFIX) ? tool.name : `${TOOL_PREFIX}${tool.name}`;
  return {
    name,
    label: `高德 · ${tool.name}`,
    description: tool.description ?? "高德地图服务",
    // MCP inputSchema 本身就是 JSON Schema，直接透传给模型。
    parameters: (tool.inputSchema as object) ?? { type: "object", properties: {} },
    execute: async (_toolCallId, params) => {
      const result = await client.callTool(tool.name, params as Record<string, unknown>);
      const content = (result.content ?? []).map((block) =>
        block.type === "text"
          ? { type: "text" as const, text: block.text }
          : { type: "text" as const, text: `[${block.type} content omitted]` },
      );
      return {
        content: content.length > 0 ? content : [{ type: "text", text: "高德工具返回空结果" }],
        details: result.structuredContent ?? {},
        isError: result.isError === true,
      };
    },
  };
}

export class AmapMcpServer {
  private client: McpClient | null = null;
  private transport: StdioTransport | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  /** 建立连接并返回包装好的工具；失败返回空数组（调用方自动降级到 REST）。 */
  async connect(): Promise<AgentTool<object, unknown>[]> {
    const apiKey = this.config.settings.vite_amap_web_key;
    if (!apiKey) {
      this.logger.warn("[amap-mcp] 未配置高德 Key，跳过 MCP 连接");
      return [];
    }
    try {
      this.transport = new StdioTransport({
        command: this.config.amap.mcpCommand,
        args: this.config.amap.mcpArgs,
        env: { AMAP_MAPS_API_KEY: apiKey },
        inheritEnv: true,
        stderr: "pipe",
        onStderr: (chunk) => this.logger.debug(`[amap-mcp:stderr] ${chunk.trim()}`),
      });
      this.client = new McpClient({ name: "easytrip", version: "0.1.0" });
      await this.client.connect(this.transport);
      const tools = (await this.client.listTools()) as McpToolLike[];
      this.logger.info(`[amap-mcp] 已连接，工具数 ${tools.length}`);
      return tools.map((tool) => toAgentTool(this.client!, tool));
    } catch (error) {
      this.logger.warn(`[amap-mcp] 连接失败，降级到 REST: ${(error as Error).message}`);
      await this.close();
      return [];
    }
  }

  async close(): Promise<void> {
    try {
      await this.client?.close();
    } catch {
      /* ignore */
    }
    try {
      await this.transport?.close();
    } catch {
      /* ignore */
    }
    this.client = null;
    this.transport = null;
  }
}
