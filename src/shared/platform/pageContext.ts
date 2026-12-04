const PAGE_CONTEXT_FLIGHT = Symbol.for('weekrow:page-context');

// Scripts in the same isolated-world turn share one page-context request; the slot clears on the
// next microtask.
export function sharePageContext(read: () => Promise<unknown>): Promise<unknown> {
  const scope = globalThis as unknown as Record<symbol, Promise<unknown> | undefined>;
  return (scope[PAGE_CONTEXT_FLIGHT] ??=
    (void Promise.resolve().then(() => {
      scope[PAGE_CONTEXT_FLIGHT] = undefined;
    }),
    read()));
}
