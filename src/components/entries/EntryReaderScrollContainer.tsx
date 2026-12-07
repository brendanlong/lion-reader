import type { ReactNode } from "react";
import { ScrollContainer } from "@/components/layout/ScrollContainerContext";
import { ACTION_BAR_CLEARANCE_PX } from "./entry-action-bar";

/** The open entry's own scroll area, which keeps scrolled-to content clear of the action bar. */
export function EntryReaderScrollContainer({ children }: { children: ReactNode }) {
  return (
    <ScrollContainer
      className="h-full overflow-y-auto"
      style={{ scrollPaddingBottom: ACTION_BAR_CLEARANCE_PX }}
    >
      {children}
    </ScrollContainer>
  );
}
