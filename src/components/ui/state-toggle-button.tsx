/**
 * StateToggleButton Component
 *
 * An icon toggle button, for toggles like the unread filter and sort order.
 */

import { type MouseEvent, type ReactNode } from "react";

/** A toolbar button's visible label: shown only where there's room for it. */
export const TOOLBAR_LABEL_CLASSES = "ui-text-sm hidden pr-1 font-medium leading-none lg:inline";

interface StateToggleButtonProps {
  /** Icon to display; may change with the state. */
  icon: ReactNode;

  /**
   * What the toggle turns on, as its accessible name and tooltip. It stays the
   * same in both states: `aria-pressed` carries the state, and a name that
   * flipped with it ("Show…"/"Hide…") would contradict it.
   */
  name: string;

  /** Visible text beside the icon on wide screens; narrower ones show the icon alone. */
  label?: string;

  /** Whether the toggle is on. */
  isPressed: boolean;

  /**
   * Callback when the button is clicked. Optional so the button can render as a
   * static, inert control during SSR (e.g. the demo's crawlable list header),
   * where no handler can cross the server/client boundary.
   */
  onToggle?: () => void;

  className?: string;
}

/**
 * @example
 * ```tsx
 * <StateToggleButton
 *   icon={showUnreadOnly ? <EyeSlashIcon /> : <EyeIcon />}
 *   name="Unread only"
 *   isPressed={showUnreadOnly}
 *   onToggle={() => setShowUnreadOnly(!showUnreadOnly)}
 * />
 * ```
 */
export function StateToggleButton({
  icon,
  name,
  label,
  isPressed,
  onToggle,
  className = "",
}: StateToggleButtonProps) {
  const handleClick = onToggle
    ? (e: MouseEvent) => {
        e.preventDefault();
        onToggle();
      }
    : undefined;

  // Pressed is a fill plus an edge, so it reads as "on" at a glance; e-paper
  // (no fills) keeps just the black edge against the unpressed gray one.
  return (
    <button
      type="button"
      onClick={handleClick}
      className={`control-outline text-muted hover:bg-surface-muted hover:text-body aria-pressed:border-edge-input aria-pressed:bg-surface-muted aria-pressed:text-body epaper:aria-[pressed=false]:border-fill-muted inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md p-2 transition-colors ${className}`}
      title={name}
      aria-label={name}
      aria-pressed={isPressed}
    >
      <span className="h-5 w-5">{icon}</span>
      {label && <span className={TOOLBAR_LABEL_CLASSES}>{label}</span>}
    </button>
  );
}
