export type OpenCodeBinding = { node: string; cli: string; home: string; profile: string };

/**
 * The installed native hooks do not establish both a non-reusable execution
 * identity and the end of delegated work. Keep the existing plugin entry point
 * available to managed installations. Retain uncertain leases for the
 * operator's existing stopped-confirmation procedure.
 */
export function openCodeLifecycle(_binding: OpenCodeBinding) {
  return {
    id: "codeatlas.host-lease",
    async setup() {
      return async () => {};
    },
  };
}
