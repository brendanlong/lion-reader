import Image from "next/image";
import { DEFAULT_FAVICON_URL } from "@/lib/favicon/dynamic-favicon";

/**
 * The lion logo beside the "Lion Reader" wordmark. It's the same SVG as the tab
 * icon, so the browser already has it cached.
 */
export function BrandLogo({ size }: { size: number }) {
  return <Image src={DEFAULT_FAVICON_URL} alt="" width={size} height={size} unoptimized />;
}
