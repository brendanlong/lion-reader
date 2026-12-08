/**
 * Extension Callback Page
 *
 * Where /extension/connect sends the new token. The extension's webNavigation
 * listener picks the token up from this URL (accepting it only with a `state`
 * it issued), saves the page that started the sign-in, and closes the tab.
 * The page itself only says so.
 *
 * URL format: /extension/callback?status=success&token=...&state=...
 */

export default function ExtensionCallbackPage() {
  return (
    <div className="bg-canvas flex min-h-screen items-center justify-center">
      <div className="max-w-md p-8 text-center">
        <div className="text-success mb-4 text-5xl">✓</div>
        <h1 className="ui-text-xl text-body mb-2 font-semibold">Extension Connected</h1>
        <p className="text-muted mb-4">The extension can now save to Lion Reader.</p>
        <p className="ui-text-sm text-faint">
          This tab will close automatically.
          <br />
          If it doesn&apos;t, you can close it manually.
        </p>
      </div>
    </div>
  );
}
