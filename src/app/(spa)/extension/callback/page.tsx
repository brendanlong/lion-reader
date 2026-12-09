/**
 * Extension Callback Page
 *
 * Where the extension's token arrives. The extension's webNavigation listener
 * picks the token up from this URL (accepting it only with a `state` it
 * issued), stores it, closes the tab, and makes any save it was waiting on.
 * The page itself only says what happened: `title` is the article a save
 * already made on the way here; without it the extension was just connected
 * (/extension/connect) and makes the save itself.
 *
 * URL format: /extension/callback?status=success&token=...&state=...[&title=...]
 *            /extension/callback?status=error&error=...
 */

interface PageProps {
  searchParams: Promise<{
    status?: string;
    token?: string;
    title?: string;
    error?: string;
  }>;
}

export default async function ExtensionCallbackPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const { status, title, error } = params;

  const isSuccess = status === "success";

  return (
    <div className="bg-canvas flex min-h-screen items-center justify-center">
      <div className="max-w-md p-8 text-center">
        {isSuccess ? (
          <>
            <div className="text-success mb-4 text-5xl">✓</div>
            <h1 className="ui-text-xl text-body mb-2 font-semibold">
              {title ? "Article Saved!" : "Extension Connected"}
            </h1>
            <p className="text-muted mb-4">{title || "The extension is saving your page."}</p>
            <p className="ui-text-sm text-faint">
              This tab will close automatically.
              <br />
              If it doesn&apos;t, you can close it manually.
            </p>
          </>
        ) : (
          <>
            <div className="text-danger mb-4 text-5xl">!</div>
            <h1 className="ui-text-xl text-body mb-2 font-semibold">Something Went Wrong</h1>
            <p className="text-muted mb-4">{error || "Failed to complete the save operation."}</p>
            <p className="ui-text-sm text-faint">Please close this tab and try again.</p>
          </>
        )}
      </div>
    </div>
  );
}
