"use client";

/**
 * The Connect button for /extension/connect (the page says why only it saves
 * and mints).
 *
 * With a pending save (an extension before 1.1.0), the click saves the page
 * first and mints the token only once that succeeds. A failed save shows its
 * error and hands nothing off: those extensions close the callback tab within
 * moments, which would hide the error and lose the page without a word. The
 * user then retries, or connects without saving.
 */

import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { PageLink } from "@/components/ui/page-link";

/** What the extension's token may do: save articles, nothing else. */
const EXTENSION_TOKEN_SCOPES = ["saved:write"] as const;

/** The token's name in Settings → API Tokens, where the user can revoke it. */
const EXTENSION_TOKEN_NAME = "Browser Extension";

/** Save errors meaning a private Google Doc needs the Google step /save walks through. */
const GOOGLE_DOCS_ERRORS = new Set([
  "NEEDS_DOCS_PERMISSION",
  "NEEDS_GOOGLE_SIGNIN",
  "NEEDS_GOOGLE_REAUTH",
]);

interface PendingSave {
  url: string;
  title: string | null;
}

interface Props {
  /** The extension's nonce, or null when the page wasn't opened by the extension. */
  state: string | null;
  /** The signed-in account the extension will save to. */
  email: string;
  /** The page an extension before 1.1.0 was saving, which Connect saves too. */
  pendingSave: PendingSave | null;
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

export function ExtensionConnectClient({ state, email, pendingSave }: Props) {
  const save = trpc.saved.save.useMutation();
  const createToken = trpc.apiTokens.create.useMutation();

  /** Mint the token and hand it to the extension, saying what was saved if anything. */
  const connect = (savedTitle: string | null) => {
    createToken.mutate(
      { name: EXTENSION_TOKEN_NAME, scopes: [...EXTENSION_TOKEN_SCOPES] },
      {
        onSuccess: ({ token }) => {
          const params = new URLSearchParams({ status: "success", token, state: state! });
          if (savedTitle) params.set("title", savedTitle);
          // A hard navigation the extension watches for; replace() keeps this
          // page out of history so Back can't land on it again.
          window.location.replace(`/extension/callback?${params}`);
        },
      }
    );
  };

  const saveAndConnect = () => {
    if (!pendingSave) {
      connect(null);
      return;
    }
    save.mutate(
      { url: pendingSave.url, title: pendingSave.title ?? undefined },
      {
        onSuccess: ({ article }) => connect(article.title || pendingSave.title || pendingSave.url),
      }
    );
  };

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

  const busy = save.isPending || createToken.isPending || createToken.isSuccess;
  const saveFailed = save.isError && !busy;

  return (
    <ConnectCard>
      <p className="ui-text-sm text-muted mt-4">
        Let the Lion Reader extension in this browser save articles to{" "}
        <span className="text-body font-medium break-all">{email}</span>?
      </p>
      <p className="ui-text-xs text-muted mt-2">
        It can only save articles. You can disconnect it any time under Settings → API Tokens.
      </p>
      {pendingSave && (
        <div className="border-edge mt-4 rounded-md border p-3 text-left">
          <p className="ui-text-xs text-muted">Connecting also saves:</p>
          {pendingSave.title && (
            <p className="ui-text-sm text-body mt-1 font-medium">{pendingSave.title}</p>
          )}
          <p className="ui-text-xs text-muted mt-1 break-all">{pendingSave.url}</p>
        </div>
      )}
      {saveFailed && (
        <Alert variant="error" className="mt-4 text-left">
          {GOOGLE_DOCS_ERRORS.has(save.error.message) ? (
            <>
              This is a private Google Doc, so saving it needs access to your Google account.{" "}
              <PageLink
                href={`/save?url=${encodeURIComponent(pendingSave!.url)}`}
                className="font-medium underline"
              >
                Save it on the save page
              </PageLink>
              , or connect without saving it.
            </>
          ) : (
            `Couldn't save this page: ${save.error.message || "unknown error"}`
          )}
        </Alert>
      )}
      {createToken.isError && (
        <Alert variant="error" className="mt-4 text-left">
          {createToken.error.message || "Failed to connect the extension"}
        </Alert>
      )}
      <Button variant="primary" className="mt-4 w-full" disabled={busy} onClick={saveAndConnect}>
        {busy ? "Connecting..." : saveFailed ? "Try again" : "Connect"}
      </Button>
      {saveFailed && (
        <Button
          variant="secondary"
          className="mt-2 w-full"
          disabled={busy}
          onClick={() => connect(null)}
        >
          Connect without saving
        </Button>
      )}
      <p className="ui-text-xs text-faint mt-3">Not now? Just close this tab.</p>
    </ConnectCard>
  );
}
