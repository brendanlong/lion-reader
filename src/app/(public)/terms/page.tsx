/**
 * Terms of Service Page
 *
 * Public page outlining Lion Reader's terms of service,
 * including acceptable use, usage limits, and account policies.
 */

import type { Metadata } from "next";
import { LegalList, LegalPage, LegalParagraph, LegalSection } from "@/components/legal/LegalProse";
import { Card } from "@/components/ui/card";
import { PageLink } from "@/components/ui/page-link";
import { TextLink } from "@/components/ui/text-link";
import { CONTACT_EMAIL } from "@/lib/contact";
import { LION_READER_ISSUES_URL, LION_READER_REPO_URL } from "@/lib/github-issue";

export const metadata: Metadata = {
  title: "Terms of Service - Lion Reader",
  description: "Terms of service for Lion Reader, a modern feed reader",
};

export default function TermsOfServicePage() {
  return (
    <LegalPage title="Terms of Service" lastUpdated="December 2026">
      <LegalSection id="overview" title="Overview">
        <LegalParagraph>
          Lion Reader is an open-source feed reader service with free and paid plans. By creating an
          account or using the service, you agree to these Terms of Service. If you do not agree to
          these terms, you may not use the service.
        </LegalParagraph>
        <LegalParagraph>
          Please also review our{" "}
          <PageLink href="/privacy" className="text-accent hover:text-accent-hover font-medium">
            Privacy Policy
          </PageLink>
          , which describes how we collect and use your data.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="eligibility" title="Eligibility and Geographic Restrictions">
        <LegalParagraph>
          Lion Reader is available only to users located in the United States. By using this
          service, you represent that you are located in the United States.
        </LegalParagraph>
        <LegalParagraph>
          <strong>Use of Lion Reader from the European Union is explicitly prohibited.</strong> This
          service is not designed to comply with the General Data Protection Regulation (GDPR) or
          other EU data protection laws. If you are located in the EU, you must not create an
          account or use this service.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="the-service" title="The Service">
        <LegalParagraph>
          Lion Reader is provided on an &quot;as is&quot; and &quot;as available&quot; basis, on
          free and paid plans alike. We make no warranties or guarantees regarding uptime,
          availability, or reliability. The service may be modified, suspended, or discontinued at
          any time without notice.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="acceptable-use" title="Acceptable Use">
        <LegalParagraph>
          You agree to use Lion Reader only for lawful purposes and in a manner consistent with its
          intended use as a personal feed reader. You must not:
        </LegalParagraph>
        <LegalList>
          <li>Use the service for any illegal activity</li>
          <li>Attempt to gain unauthorized access to other users&apos; accounts or data</li>
          <li>Use the service to distribute malware, spam, or other harmful content</li>
          <li>
            Interfere with or disrupt the service, servers, or networks connected to the service
          </li>
          <li>
            Use automated tools, bots, or scripts to access the service in a manner that exceeds
            reasonable personal use
          </li>
          <li>Scrape, harvest, or collect data from the service beyond your own account data</li>
          <li>Resell, redistribute, or sublicense access to the service</li>
          <li>Use the service in any way that violates applicable laws or regulations</li>
        </LegalList>
      </LegalSection>

      <LegalSection id="usage-limits" title="Usage Limits">
        <LegalParagraph>
          To ensure fair usage and maintain service stability, Lion Reader enforces the following
          limits. These limits are subject to change at any time.
        </LegalParagraph>
        <Card padding="md" className="mt-4">
          <ul className="text-muted list-disc space-y-2 pl-6">
            <li>
              <strong>Subscriptions, newsletter addresses, saves, uploads and AI features:</strong>{" "}
              Limited by your account&apos;s plan, shown under Settings → Account
            </li>
            <li>
              <strong>Feed size:</strong> Individual feed responses are limited to 10 MB
            </li>
            <li>
              <strong>Feed entries:</strong> Up to 100 entries parsed per feed update
            </li>
            <li>
              <strong>Saved articles:</strong> Individual saved article pages are limited to 5 MB
            </li>
            <li>
              <strong>Ebooks:</strong> Uploaded ebooks are limited to 20 MB
            </li>
            <li>
              <strong>Email newsletters:</strong> Individual newsletter emails are limited to 2 MB
            </li>
            <li>
              <strong>API rate limits:</strong> Requests are rate-limited to prevent abuse
            </li>
          </ul>
        </Card>
        <LegalParagraph>
          Exceeding these limits may result in requests being rejected. Persistent or deliberate
          attempts to circumvent these limits may result in account suspension or termination.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="paid-plans" title="Paid Plans and Billing">
        <LegalParagraph>
          Paid plans are billed in advance, monthly or yearly, through our payment processor,
          Stripe. The price is shown before you buy, and taxes may be added where they apply.
        </LegalParagraph>
        <LegalList>
          <li>
            <strong>Renewal:</strong> Your plan renews automatically at the end of each billing
            period, at the price you bought it at unless we&apos;ve told you of a change as below,
            until you cancel.
          </li>
          <li>
            <strong>Cancelling:</strong> You can cancel at any time under Settings → Account → Plan
            → Manage billing. You keep the paid plan until the end of the period you&apos;ve paid
            for, and you won&apos;t be charged again.
          </li>
          <li>
            <strong>Refunds:</strong> Payments aren&apos;t refunded for partly used billing periods,
            except where the law requires it. If we close your account for a reason other than your
            breaking these terms, we refund the unused part of your current period.
          </li>
          <li>
            <strong>Price changes:</strong> We&apos;ll tell you by email before a new price applies
            to your next renewal, so you can cancel first.
          </li>
          <li>
            <strong>Failed payments:</strong> If a renewal can&apos;t be charged, Stripe retries it
            for a while; if it still fails, the subscription ends and you lose the paid plan&apos;s
            limits and features. Nothing is deleted, but you can&apos;t add more than your plan then
            allows.
          </li>
          <li>
            <strong>Deleting your account</strong> cancels your plan immediately, without a refund
            for the rest of the period.
          </li>
        </LegalList>
      </LegalSection>

      <LegalSection id="account-termination" title="Account Termination">
        <LegalParagraph>
          <strong>
            We reserve the right to suspend or terminate any account at any time and for any reason,
            with or without notice.
          </strong>{" "}
          Reasons for termination may include, but are not limited to:
        </LegalParagraph>
        <LegalList>
          <li>Violation of these Terms of Service</li>
          <li>
            Violation of the <TextLink href="#acceptable-use">Acceptable Use</TextLink> policy above
          </li>
          <li>Abusive or excessive usage that impacts the service for other users</li>
          <li>Inactivity for an extended period</li>
          <li>Any reason at our sole discretion</li>
        </LegalList>
        <LegalParagraph>
          You may also delete your account at any time. Upon termination, your personal data will be
          handled according to our{" "}
          <PageLink href="/privacy" className="text-accent hover:text-accent-hover font-medium">
            Privacy Policy
          </PageLink>
          .
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="intellectual-property" title="Intellectual Property">
        <LegalParagraph>
          Lion Reader is open-source software. The source code is available on{" "}
          <TextLink href={LION_READER_REPO_URL} external>
            GitHub
          </TextLink>
          . Content you subscribe to or save through the service remains the property of its
          respective owners. We do not claim ownership of any content fetched from external feeds.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="limitation-of-liability" title="Limitation of Liability">
        <LegalParagraph>
          To the maximum extent permitted by law, Lion Reader and its operators shall not be liable
          for any indirect, incidental, special, consequential, or punitive damages, or any loss of
          data, use, or profits, arising out of or related to your use of the service.
        </LegalParagraph>
        <LegalParagraph>
          The service is provided &quot;as is&quot; without warranty of any kind, express or
          implied, including but not limited to warranties of merchantability, fitness for a
          particular purpose, or non-infringement.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="changes" title="Changes to These Terms">
        <LegalParagraph>
          We may update these Terms of Service from time to time. We will notify users of material
          changes by posting the updated terms on this page with a new &quot;Last updated&quot;
          date. Your continued use of the service after changes are posted constitutes acceptance of
          the updated terms.
        </LegalParagraph>
      </LegalSection>

      <LegalSection id="contact" title="Contact">
        <LegalParagraph>
          {CONTACT_EMAIL && (
            <>
              If you have any questions about these Terms of Service, email us at{" "}
              <TextLink href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</TextLink>.{" "}
            </>
          )}
          For bug reports and feature requests, please open an issue on our{" "}
          <TextLink href={LION_READER_ISSUES_URL} external>
            GitHub repository
          </TextLink>
          .
        </LegalParagraph>
      </LegalSection>
    </LegalPage>
  );
}
