import Image from "next/image";
import { DEFAULT_FAVICON_URL, faviconUrl } from "@/lib/favicon/dynamic-favicon";

const EINK_LOGO_URL = faviconUrl({ kind: "eink" });

/**
 * The lion logo beside the "Lion Reader" wordmark. It's the same SVG as the tab
 * icon, so the browser already has it cached. The e-paper theme swaps in the
 * black-and-gray logo. Both images are lazy, so browsers with lazy loading
 * don't fetch the hidden one.
 */
export function BrandLogo({ size }: { size: number }) {
  return (
    <>
      <Image
        src={DEFAULT_FAVICON_URL}
        alt=""
        width={size}
        height={size}
        unoptimized
        className="epaper:hidden"
      />
      <Image
        src={EINK_LOGO_URL}
        alt=""
        width={size}
        height={size}
        unoptimized
        className="epaper:block hidden"
      />
    </>
  );
}
