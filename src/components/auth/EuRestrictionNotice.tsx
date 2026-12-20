/**
 * Shared explanation of why Lion Reader isn't available in the European Union on
 * EU-restricted instances (EU_RESTRICTED=true / the `euRestricted` signup-config
 * flag).
 *
 * The prose is deduplicated here so the registration warning (which can't sign
 * up) and the complete-signup footnote (which confirms you're not in the EU)
 * stay in sync. Keep it as inline phrasing so each caller can wrap it in
 * whatever container fits its context.
 */

import { PageLink } from "@/components/ui/page-link";
import { LION_READER_REPO_URL } from "@/lib/github-issue";

export function EuRestrictionReason() {
  return (
    <>
      Despite our strict{" "}
      <PageLink href="/privacy" target="_blank" rel="noopener noreferrer" className="underline">
        privacy policy
      </PageLink>
      , EU law would require us to hire a{" "}
      <a
        href="https://www.privacypolicies.com/blog/eu-data-rep-gdpr/"
        target="_blank"
        rel="noopener noreferrer"
        className="underline"
      >
        GDPR Data Representative
      </a>
      , which isn&apos;t viable for a free project. You&apos;re welcome to{" "}
      <a
        href={LION_READER_REPO_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="underline"
      >
        self-host Lion Reader
      </a>{" "}
      instead.
    </>
  );
}
