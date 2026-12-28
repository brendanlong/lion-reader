/**
 * SubscriptionItem Component
 *
 * A single subscription item in the sidebar navigation.
 * Shows the subscription title, unread count, and action buttons on hover.
 */

"use client";

import { IconButton } from "@/components/ui/icon-button";
import { EditIcon, CloseIcon } from "@/components/ui/icons";
import { ClientLink } from "@/components/ui/client-link";
import type { SubscriptionRow } from "@/lib/local-db/subscriptions";
import { untitledSubscriptionLabel } from "@/lib/collections";
import { useShowUnreadCounts } from "@/lib/hooks/useShowUnreadCounts";

// ============================================================================
// Types
// ============================================================================

export interface SubscriptionItemProps {
  subscription: {
    id: string;
    type: SubscriptionRow["type"];
    title: string | null;
    unreadCount: number;
  };
  isActive: boolean;
  /** Called with the link href when the subscription link is clicked */
  onClose: (href: string) => void;
  onEdit: () => void;
  onUnsubscribe: () => void;
  /** Called on mousedown with the link href (e.g., to prefetch data) */
  onPrefetch?: (href: string) => void;
}

// ============================================================================
// SubscriptionItem Component
// ============================================================================

export function SubscriptionItem({
  subscription,
  isActive,
  onClose,
  onEdit,
  onUnsubscribe,
  onPrefetch,
}: SubscriptionItemProps) {
  const isCollection = subscription.type === "collection";
  const displayTitle = subscription.title || untitledSubscriptionLabel(subscription.type);
  const subHref = `/subscription/${subscription.id}`;
  const showUnreadCounts = useShowUnreadCounts();

  return (
    <li className="group relative flex items-center">
      <ClientLink
        href={subHref}
        onNavigate={onClose}
        onPrefetch={onPrefetch}
        aria-current={isActive ? "page" : undefined}
        className={`ui-text-sm flex min-h-[44px] min-w-0 flex-1 items-center justify-between rounded-md px-3 py-2 transition-colors ${
          isActive
            ? "control-outline bg-surface-nav-current text-body"
            : "control-outline-none text-body hover:bg-surface-muted"
        }`}
      >
        {/* pr-8 keeps long titles clear of the desktop hover-overlay buttons;
            on hover-less devices the buttons are in-flow, so reclaim the space */}
        <span className="hover-none:pr-2 truncate pr-8">{displayTitle}</span>
        {showUnreadCounts && subscription.unreadCount > 0 && (
          <span className="ui-text-xs text-muted shrink-0 tabular-nums group-hover:hidden">
            ({subscription.unreadCount})
          </span>
        )}
      </ClientLink>

      {/* Action buttons — revealed on hover (and untappable while hidden, so an
          invisible button never swallows a click); on hover-less devices they
          sit in-flow after the unread count, always visible. There, an invisible
          ::before stretches each 28px button toward a 44px touch target without
          moving anything: vertically to the row's height, sideways to the middle
          of the gap between them, and outward into the link's px-3 (edit) or
          this wrapper's pr-1 plus most of the sidebar's p-3 (unsubscribe). Offsets
          are 1px larger than that geometry: ::before is positioned inside
          IconButton's control-outline border. */}
      <div className="hover-none:static hover-none:translate-y-0 hover-none:pr-1 hover-none:opacity-100 hover-none:pointer-events-auto pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
        <IconButton
          icon={<EditIcon />}
          aria-label={`Edit ${displayTitle}`}
          title={isCollection ? "Edit collection" : "Edit subscription"}
          size="sm"
          variant="subtle"
          className="hover-none:before:absolute hover-none:before:-inset-y-[9px] hover-none:before:-right-[2px] hover-none:before:-left-[13px] relative"
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
        />
        <IconButton
          icon={<CloseIcon className="h-3.5 w-3.5" />}
          aria-label={isCollection ? `Delete ${displayTitle}` : `Unsubscribe from ${displayTitle}`}
          title={isCollection ? "Delete collection" : "Unsubscribe"}
          size="sm"
          variant="subtle"
          className="hover-none:before:absolute hover-none:before:-inset-y-[9px] hover-none:before:-right-[16px] hover-none:before:-left-[2px] relative"
          onClick={(e) => {
            e.stopPropagation();
            onUnsubscribe();
          }}
        />
      </div>
    </li>
  );
}
