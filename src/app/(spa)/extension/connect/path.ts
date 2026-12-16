/** What /extension/connect takes: see its page. */
export interface ExtensionConnectParams {
  state?: string;
  /** The page an extension before 1.1.0 was saving, which Connect saves too. */
  url?: string;
  title?: string;
}

/** The /extension/connect URL for these parameters, dropping absent ones. */
export function extensionConnectPath({ state, url, title }: ExtensionConnectParams): string {
  const params = new URLSearchParams();
  if (url) params.set("url", url);
  if (title) params.set("title", title);
  if (state) params.set("state", state);
  const query = params.toString();
  return `/extension/connect${query ? `?${query}` : ""}`;
}
