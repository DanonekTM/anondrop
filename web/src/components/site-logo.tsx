import Image from "next/image";
import Link from "next/link";
import { cn } from "@/lib/utils";
// The 192px icon, not public/logo.png (4000px, 700 KB), which is far too heavy for a header.
import logo from "../../public/icons/android-chrome-192x192.png";

// The logo at the very top of a page. With `withName`, the wordmark sits beside it.
export function SiteLogo({ withName = false, className }: { withName?: boolean; className?: string }) {
  return (
    <Link href="/" className={cn("inline-flex items-center gap-3", className)} aria-label="AnonDrop.link home">
      <Image src={logo} alt="" width={56} height={56} className="rounded-xl" priority />
      {withName && (
        <span className="text-2xl md:text-3xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-primary to-primary/60">
          AnonDrop.link
        </span>
      )}
    </Link>
  );
}
