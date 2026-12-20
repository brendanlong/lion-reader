"use client";

import { Button } from "@/components/ui/button";

/**
 * Hands this page's URL (the sign-in redirect) to the debug app through its
 * dev-only `action` intent filter, which Chrome opens from an `intent:` link. Built on click, so the code never ends up in the markup.
 */
export function OpenInDebugApp({ packageName, action }: { packageName: string; action: string }) {
  function open() {
    const url = new URL(window.location.href);
    window.location.href =
      `intent://${url.host}${url.pathname}${url.search}#Intent;` +
      `scheme=${url.protocol.replace(":", "")};` +
      `action=${action};` +
      `package=${packageName};end`;
  }

  return (
    <Button className="mt-4 w-full" onClick={open}>
      Open in the debug app
    </Button>
  );
}
