export interface SessionClient {
  label: string;
  /** The raw user agent, shown when the label doesn't already say what it is. */
  detail: string | null;
  isMobile: boolean;
}

function detectBrowser(userAgent: string): string | null {
  if (userAgent.includes("Firefox/")) return "Firefox";
  if (userAgent.includes("Edg/")) return "Microsoft Edge";
  if (userAgent.includes("Opera/") || userAgent.includes("OPR/")) return "Opera";
  if (userAgent.includes("Chrome/")) return "Chrome";
  if (userAgent.includes("Safari/")) return "Safari";
  return null;
}

function detectPlatform(userAgent: string): string | null {
  if (userAgent.includes("iPhone") || userAgent.includes("iPad")) return "iOS";
  if (userAgent.includes("Android")) return "Android";
  if (userAgent.includes("Mac OS")) return "macOS";
  if (userAgent.includes("Windows")) return "Windows";
  if (userAgent.includes("Linux")) return "Linux";
  return null;
}

export function describeSessionClient(session: {
  userAgent: string | null;
  isGoogleReaderApp: boolean;
}): SessionClient {
  const { userAgent, isGoogleReaderApp } = session;
  const browser = userAgent ? detectBrowser(userAgent) : null;
  const platform = userAgent ? detectPlatform(userAgent) : null;
  const isMobile = platform === "iOS" || platform === "Android";

  if (isGoogleReaderApp) {
    return { label: "Google Reader app", detail: userAgent, isMobile };
  }

  if (!browser && !platform) {
    return { label: "Unknown app", detail: userAgent, isMobile };
  }

  return {
    label: `${browser ?? "Unknown browser"} on ${platform ?? "unknown device"}`,
    detail: browser && platform ? null : userAgent,
    isMobile,
  };
}
