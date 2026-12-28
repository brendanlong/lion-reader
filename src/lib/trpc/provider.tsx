/**
 * tRPC Provider
 *
 * Wraps the application with React Query and tRPC providers.
 * This must be used at the root of the app for tRPC hooks to work.
 */

"use client";

import { useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  httpBatchLink,
  httpBatchStreamLink,
  httpLink,
  splitLink,
  type TRPCLink,
} from "@trpc/client";
import superjson from "superjson";
import { UPLOAD_PROCEDURES } from "@/lib/upload-limits";
import type { AppRouter } from "@/server/trpc/root";
import { trpc } from "./client";
import { getQueryClient } from "./query-client";

/**
 * Get the base URL for API requests.
 * Uses window.location in browser, empty string on server.
 *
 * Note: auth-error handling (UNAUTHORIZED → /login, SIGNUP_CONFIRMATION_REQUIRED →
 * /complete-signup) is deliberately NOT here. It lives in `<AuthErrorHandler>`,
 * mounted only inside the authenticated app SPA — see that component. TRPCProvider
 * is generic wiring shared by auth/demo/save surfaces where a global auth redirect
 * would be wrong.
 */
function getBaseUrl() {
  if (typeof window !== "undefined") {
    // Browser: use relative URL
    return "";
  }
  // SSR: use localhost
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

/** A call's tRPC context for one that must outlive the page (see `createHttpLinks`). */
export const KEEPALIVE_CONTEXT = { keepalive: true };

function createHttpLinks(): TRPCLink<AppRouter>[] {
  const options = {
    url: `${getBaseUrl()}/api/trpc`,
    transformer: superjson,
    // Include credentials for cookie-based auth
    fetch(url: URL | RequestInfo, init?: RequestInit) {
      return fetch(url, {
        ...init,
        credentials: "include" as const,
      });
    },
  };
  return [
    splitLink({
      condition: (op) => UPLOAD_PROCEDURES.has(op.path),
      true: httpLink(options),
      false: splitLink({
        // Sent as the page goes away (`KEEPALIVE_CONTEXT`), so the browser
        // finishes it after the page has gone. Alone: the browser caps how
        // much a page may send this way.
        condition: (op) => op.context.keepalive === true,
        true: httpLink({
          ...options,
          fetch: (url, init) => options.fetch(url, { ...init, keepalive: true }),
        }),
        false: splitLink({
          // A streamed batch answers each call as it finishes, so a slow one
          // doesn't hold up the rest, but it sends its headers before any call
          // runs: whatever sets a cookie (the auth router, account deletion)
          // goes in a plain batch.
          condition: (op) => op.type === "query" && !op.path.startsWith("auth."),
          true: httpBatchStreamLink(options),
          false: httpBatchLink(options),
        }),
      }),
    }),
  ];
}

interface TRPCProviderProps {
  /**
   * Link chain override. Defaults to the batching HTTP link against
   * `/api/trpc`; the public demo passes an in-process handler link
   * (`createHandlerLink`) so the same hooks resolve from canned data.
   */
  links?: TRPCLink<AppRouter>[];
  children: ReactNode;
}

/**
 * TRPC Provider component.
 * Wrap your app with this to enable tRPC hooks.
 *
 * @example
 * ```tsx
 * // In your root layout:
 * <TRPCProvider>
 *   {children}
 * </TRPCProvider>
 * ```
 */
export function TRPCProvider({ links, children }: TRPCProviderProps) {
  // Use the shared QueryClient from query-client.ts
  // This ensures server prefetching and client components use the same instance
  // during SSR, preventing hydration mismatches.
  const queryClient = getQueryClient();

  const [trpcClient] = useState(() => trpc.createClient({ links: links ?? createHttpLinks() }));

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </trpc.Provider>
  );
}
