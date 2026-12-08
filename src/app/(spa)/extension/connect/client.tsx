"use client";

/**
 * The Connect button for /extension/connect (the page says why only it mints).
 */

import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";

/** What the extension's token may do: save articles, nothing else. */
const EXTENSION_TOKEN_SCOPES = ["saved:write"] as const;

/** The token's name in Settings → API Tokens, where the user can revoke it. */
const EXTENSION_TOKEN_NAME = "Browser Extension";

interface Props {
  /** The extension's nonce, or null when the page wasn't opened by the extension. */
  state: string | null;
  /** The signed-in account the extension will save to. */
  email: string;
}

function ConnectCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-canvas flex min-h-screen flex-col items-center justify-center p-4">
      <div className="border-edge bg-surface w-full max-w-sm rounded-lg border p-6 text-center shadow-sm">
        <h1 className="ui-text-lg text-body font-semibold">Connect browser extension</h1>
        {children}
      </div>
    </div>
  );
}

export function ExtensionConnectClient({ state, email }: Props) {
  const createToken = trpc.apiTokens.create.useMutation({
    onSuccess: ({ token }) => {
      if (!state) return;
      // A hard navigation the extension watches for; replace() keeps this page
      // out of history so Back can't land on it again.
      window.location.replace(
        `/extension/callback?status=success&token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}`
      );
    },
  });

  if (!state) {
    return (
      <ConnectCard>
        <Alert variant="error" className="mt-4 text-left">
          Open this page from the Lion Reader extension: save any page with it and it will bring you
          here.
        </Alert>
      </ConnectCard>
    );
  }

  const busy = createToken.isPending || createToken.isSuccess;

  return (
    <ConnectCard>
      <p className="ui-text-sm text-muted mt-4">
        Let the Lion Reader extension in this browser save articles to{" "}
        <span className="text-body font-medium break-all">{email}</span>?
      </p>
      <p className="ui-text-xs text-muted mt-2">
        It can only save articles. You can disconnect it any time under Settings → API Tokens.
      </p>
      {createToken.isError && (
        <Alert variant="error" className="mt-4 text-left">
          {createToken.error.message || "Failed to connect the extension"}
        </Alert>
      )}
      <div className="mt-4 flex gap-2">
        <Button variant="secondary" className="flex-1" onClick={() => window.close()}>
          Cancel
        </Button>
        <Button
          variant="primary"
          className="flex-1"
          disabled={busy}
          onClick={() =>
            createToken.mutate({
              name: EXTENSION_TOKEN_NAME,
              scopes: [...EXTENSION_TOKEN_SCOPES],
            })
          }
        >
          {busy ? "Connecting..." : "Connect"}
        </Button>
      </div>
    </ConnectCard>
  );
}
