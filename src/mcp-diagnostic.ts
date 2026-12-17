import { AsyncLocalStorage } from "node:async_hooks";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  InitializeRequestSchema,
  InitializeResultSchema,
  RELATED_TASK_META_KEY,
  isInitializedNotification,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { PublicDiagnostic } from "./public-diagnostic.js";

const diagnosticKey = "codeatlas/error";

export function toolDiagnostic(value: PublicDiagnostic | undefined) {
  return value ? { _meta: { [diagnosticKey]: value } } : {};
}

type Incoming = { id: RequestId } & (
  { kind: "initialize" } |
  { kind: "overflow"; diagnostic: PublicDiagnostic; sent: boolean }
);
type ClassifyOverflow = (args: unknown) => PublicDiagnostic | undefined;

export function diagnosticTransport(
  stdio: Transport,
  registered: ReadonlyMap<string, ClassifyOverflow>,
): Transport {
  // The store belongs to this connection. The SDK creates the response chain
  // synchronously in onmessage; overlapping calls never share its store.
  const requests = new AsyncLocalStorage<Incoming | undefined>();
  let initializationWrites = 0;
  let initializeSent = false;
  let initialized = false;
  const transport: Transport = {
    async start() {
      stdio.onclose = () => {
        initializeSent = initialized = false;
        transport.onclose?.();
      };
      stdio.onerror = error => transport.onerror?.(error);
      stdio.onmessage = (message, extra) => {
        let incoming: Incoming | undefined;
        if (isJSONRPCRequest(message)) {
          if (message.method === "initialize" && InitializeRequestSchema.safeParse(message).success) {
            incoming = { kind: "initialize", id: message.id };
          } else if (initialized && message.method === "tools/call") {
            const name = message.params?.name;
            const classify = typeof name === "string" ? registered.get(name) : undefined;
            if (classify) {
              const parsed = CallToolRequestSchema.safeParse(message);
              if (parsed.success && !parsed.data.params.task && parsed.data.params._meta?.[RELATED_TASK_META_KEY] === undefined) {
                const diagnostic = classify(parsed.data.params.arguments);
                if (diagnostic) incoming = { kind: "overflow", id: message.id, diagnostic, sent: false };
              }
            }
          }
        } else if ((initializeSent || initializationWrites > 0) && isJSONRPCNotification(message) && isInitializedNotification(message)) {
          initialized = true;
        }
        requests.run(incoming, () => transport.onmessage?.(message, extra));
      };
      await stdio.start();
    },
    close: () => stdio.close(),
    async send(message, options) {
      const incoming = requests.getStore();
      if (incoming && isJSONRPCResultResponse(message) && message.id === incoming.id) {
        if (incoming.kind === "initialize" && InitializeResultSchema.safeParse(message.result).success) {
          // The client can observe the frame while send is still waiting for
          // the underlying stream to drain.
          initializationWrites += 1;
          try {
            await stdio.send(message, options);
            initializeSent = true;
          } finally {
            initializationWrites -= 1;
            if (!initializeSent && !initializationWrites) initialized = false;
          }
          return;
        }
        if (incoming.kind === "overflow" && !incoming.sent && message.result.isError === true &&
            CallToolResultSchema.safeParse(message.result).success) {
          incoming.sent = true;
          return stdio.send({
            ...message,
            result: {
              ...message.result,
              _meta: { ...message.result._meta, [diagnosticKey]: incoming.diagnostic },
            },
          }, options);
        }
      }
      return stdio.send(message, options);
    },
  };
  return transport;
}
