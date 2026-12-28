import { useEffect, useState, type CSSProperties } from "react";
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

/** The parts of a tool result the widgets read. */
export type WidgetContentBlock = { type: string; text?: string };

export type WidgetToolResult = {
  content?: WidgetContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type WidgetConnection = {
  app: App | null;
  isConnected: boolean;
  connectionError: Error | null;
  toolResult: WidgetToolResult | null;
  toolInput: Record<string, unknown> | null;
  cancelReason: string | null;
  hostContext: McpUiHostContext | undefined;
  safeAreaStyle: CSSProperties;
};

/**
 * Connects a widget to its MCP Apps host and captures the tool call that
 * opened it.
 *
 * The `ontoolinput`, `ontoolresult` and `ontoolcancelled` handlers are set in
 * `onAppCreated`, before the connection handshake, so the host's first
 * notifications are never missed. Host styling (CSS variables, theme and
 * fonts) is applied by `useHostStyles`; safe-area insets become CSS variables
 * on the widget wrapper so the host's notches and composer do not cover it.
 */
export function useWidgetConnection(name: string, version = "0.1.0"): WidgetConnection {
  const [toolResult, setToolResult] = useState<WidgetToolResult | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [cancelReason, setCancelReason] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.ontoolinput = (params) => {
        setToolInput(params.arguments ?? {});
      };
      created.ontoolresult = (result) => {
        setCancelReason(null);
        setToolResult(result as unknown as WidgetToolResult);
      };
      created.ontoolcancelled = (params) => {
        setCancelReason(params.reason ?? "The tool call was cancelled.");
      };
      created.onhostcontextchanged = (context) => {
        setHostContext((previous) => ({ ...previous, ...context }));
      };
    },
  });

  useEffect(() => {
    if (isConnected && app) {
      setHostContext(app.getHostContext());
    }
  }, [isConnected, app]);

  useHostStyles(app, app?.getHostContext());

  const insets = hostContext?.safeAreaInsets;
  const safeAreaStyle = {
    "--widget-safe-top": `${Math.max(0, insets?.top ?? 0)}px`,
    "--widget-safe-right": `${Math.max(0, insets?.right ?? 0)}px`,
    "--widget-safe-bottom": `${Math.max(0, insets?.bottom ?? 0)}px`,
    "--widget-safe-left": `${Math.max(0, insets?.left ?? 0)}px`,
  } as CSSProperties;

  return {
    app,
    isConnected,
    connectionError: error,
    toolResult,
    toolInput,
    cancelReason,
    hostContext,
    safeAreaStyle,
  };
}
