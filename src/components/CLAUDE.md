# Components

## Reuse before building

- **Check `src/components/ui/` before creating a primitive** (list it; don't assume one is missing) and `@/components/ui/icons` before adding an inline SVG. Import from the source file (`@/components/ui/button`). Extract a component once a pattern appears three times.
- Keep an icon local only when it's a one-off illustration.
- Settings pages use `SettingsSection`, not a hand-rolled section/card shell, and `EditablePreferenceField` for a stored value edited with Change/Save/Cancel.
- A new settings section needs an entry in `settings/settings-search.ts`, or settings search won't find it.
- **Messages**: an action's outcome is a toast, a failure as `toast.error("Failed to …", { description: error.message })`; a problem with what the user entered shows at the input (`Input`'s `error`); an inline `Alert` is only for what must stay on screen (a new token, import results, a load error, an OAuth redirect's result). Never both for one event.
- `StatusCard`, `Alert` and the `Input` error state are already themed; reuse them rather than building a colored box.
- Shared UI components meet the 44px touch-target minimum; keep it that way.

## Styling

- **Font sizes**: `ui-text-*` classes, never `text-xs`/`text-sm`/….
- **Colors**: semantic tokens only (`text-muted`, `bg-surface`, `border-edge`, `text-danger`, `bg-primary-solid`, …), never a raw light/dark pair. Each role and its value per theme (light, `.dark`, `.epaper`) is defined and commented in `src/app/globals.css`; pick by role there. `pnpm check:colors` (CI) fails on any new raw Tailwind color utility; its header lists the few allowed exceptions and what to do when no token fits.
- Don't add a darker title/emphasis text token: headings share `text-body` on purpose (#1227).
- Status hues: `info` blue is informational (and the AI summary card), `danger` red is errors, the amber accent is brand/interactive, `warning` is amber too but always as icon + bordered subtle box, `star` only for the favorite icon. Text on a solid `success`/`warning` fill uses the `-banner` tokens, not `-solid` (which fails AA with white; #1177).
- The sidebar's active row stays neutral, not accent: it sits beside the article being read. Everywhere else the accent marks the selected one of a set (option chips, switches, the settings section nav).
- **Focus**: the global `:focus-visible` outline in `globals.css` is the only focus indicator. Never add `focus:ring-*`, `focus:border-*` or `focus:outline-none`, and never put `transition-all` on a focusable element (the outline animates in). An invisible-but-focusable control hides its own chrome, not the element (`opacity-0` hides the outline too; see `ui/drop-zone-file-input.ts`).
- **Themes**: `dark:` doesn't apply to e-paper (`.epaper` is light-like). E-paper carries state on **borders, never fills** (the `globals.css` e-paper comment says why): a control that's borderless in light/dark needs `control-outline` (unless it sits in an outlined group like the reader's action bar, whose edge stands in for it), and anything distinguished by a fill or border color needs a border story there — black edge = active/selected/unread, `border-fill-muted` = passive/read. Use the `epaper:` variant sparingly.

## Screenshots in frontend PRs

Add before/after screenshots when a change affects the UI; for color/theme changes, cover light, dark and e-paper. `/demo` needs no auth (locally under `pnpm dev:local`, or lionreader.com/demo) and the Playwright MCP tools can drive it. For a "before" shot, `git checkout master -- <files>`, screenshot, then `git checkout HEAD -- <files>`. Save shots under the gitignored `.playwright-mcp/`, and host them on the orphan `assets` branch (its README has the plumbing), never on `master` or a feature branch.
