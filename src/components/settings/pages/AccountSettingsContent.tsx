/**
 * Account Settings Content
 *
 * Who the account is and what it's on: account info, plan and billing, and
 * account deletion. Signing in (password, linked accounts) is under Security.
 */

"use client";

import { Suspense } from "react";
import { trpc } from "@/lib/trpc/client";
import { CheckIcon } from "@/components/ui/icons";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { DeleteAccountSection } from "@/components/settings/DeleteAccountSection";
import { BillingControls, BillingReturnSync } from "@/components/settings/BillingControls";
import {
  AI_PLAN_QUOTAS,
  PLAN_NAMES,
  PLAN_QUOTAS,
  PLAN_QUOTA_NAMES,
  formatQuotaLimit,
} from "@/lib/plans";

export function AccountInfoSection() {
  const userQuery = trpc.auth.me.useQuery();

  return (
    <SettingsSection id="account-info" title="Account Information">
      {userQuery.isLoading ? (
        <div className="space-y-4">
          <div className="bg-fill-muted h-5 w-48 animate-pulse rounded" />
          <div className="bg-fill-muted h-5 w-32 animate-pulse rounded" />
        </div>
      ) : userQuery.error ? (
        <p className="ui-text-sm text-danger">Failed to load account information</p>
      ) : (
        <dl className="space-y-4">
          <div>
            <dt className="ui-text-sm text-muted font-medium">Email</dt>
            <dd className="ui-text-sm text-body mt-1">{userQuery.data?.user.email}</dd>
          </div>
          <div>
            <dt className="ui-text-sm text-muted font-medium">Email verified</dt>
            <dd className="ui-text-sm text-body mt-1">
              {userQuery.data?.user.emailVerifiedAt ? (
                <span className="text-success inline-flex items-center">
                  <CheckIcon className="mr-1 h-4 w-4" />
                  Verified
                </span>
              ) : (
                <span className="text-muted">Not verified</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="ui-text-sm text-muted font-medium">Member since</dt>
            <dd className="ui-text-sm text-body mt-1">
              {userQuery.data?.user.createdAt
                ? new Date(userQuery.data.user.createdAt).toLocaleDateString("en-US", {
                    year: "numeric",
                    month: "long",
                    day: "numeric",
                  })
                : "Unknown"}
            </dd>
          </div>
        </dl>
      )}
    </SettingsSection>
  );
}

function formatUsage(used: number, limit: number | null): string {
  return limit === null
    ? `${used.toLocaleString()} (no limit)`
    : `${used.toLocaleString()} of ${limit.toLocaleString()}`;
}

export function PlanSection() {
  // Usage changes on other pages (subscribing, adding an address), so read it
  // fresh whenever the section is shown instead of patching it from each.
  const planQuery = trpc.users["me.plan"].useQuery(undefined, { refetchOnMount: "always" });
  const data = planQuery.data;

  return (
    <SettingsSection id="plan" title="Plan">
      {planQuery.isLoading ? (
        <div className="bg-fill-muted h-5 w-48 animate-pulse rounded" />
      ) : planQuery.error || !data ? (
        <p className="ui-text-sm text-danger">Failed to load your plan</p>
      ) : (
        <dl className="space-y-4">
          <div>
            <dt className="ui-text-sm text-muted font-medium">Plan</dt>
            <dd className="ui-text-sm text-body mt-1">
              {PLAN_NAMES[data.plan]}
              {data.gifted && (
                <span className="text-muted">
                  {" "}
                  — given to you by Lion Reader, so there&apos;s nothing to pay
                </span>
              )}
            </dd>
          </div>
          <div>
            <dt className="ui-text-sm text-muted font-medium">Subscriptions and collections</dt>
            <dd className="ui-text-sm text-body mt-1 tabular-nums">
              {formatUsage(data.usage.subscriptions, data.limits.maxSubscriptions)}
            </dd>
          </div>
          <div>
            <dt className="ui-text-sm text-muted font-medium">Newsletter email addresses</dt>
            <dd className="ui-text-sm text-body mt-1 tabular-nums">
              {formatUsage(data.usage.ingestAddresses, data.limits.maxIngestAddresses)}
            </dd>
          </div>
          {PLAN_QUOTAS.map((quota) => (
            <div key={quota}>
              <dt className="ui-text-sm text-muted font-medium">{PLAN_QUOTA_NAMES[quota]}</dt>
              <dd className="ui-text-sm text-body mt-1 tabular-nums">
                {AI_PLAN_QUOTAS.has(quota) &&
                (data.serverKeyModels?.length === 0 || data.limits.quotas[quota] === "excluded")
                  ? "With your own API key only"
                  : formatQuotaLimit(data.limits.quotas[quota])}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {data && (
        <p className="ui-text-sm text-muted mt-4">
          AI limits count only what runs on Lion Reader&apos;s keys. Your own API keys aren&apos;t
          limited.
        </p>
      )}
      {data && <BillingControls plan={data.plan} />}
    </SettingsSection>
  );
}

export default function AccountSettingsContent() {
  return (
    <div className="space-y-8">
      {/* Needs Suspense for useSearchParams */}
      <Suspense fallback={null}>
        <BillingReturnSync />
      </Suspense>

      <AccountInfoSection />
      <PlanSection />
      <DeleteAccountSection />
    </div>
  );
}
