import Image from "next/image";
import Link from "next/link";
import { cn } from "@/lib/utils";
// The 192px icon, not public/logo.png (4000px, 700 KB), which is far too heavy for a header.
import logo from "../../public/icons/android-chrome-192x192.png";

// The logo at the very top of a page. With `withName`, the wordmark sits under it,
// styled like the home page heading.
export function SiteLogo({ withName = false, className }: { withName?: boolean; className?: string }) {
  return (
    <Link href="/" className={cn("inline-flex flex-col items-center gap-4", className)} aria-label="AnonDrop.link home">
      <Image src={logo} alt="" width={56} height={56} className="rounded-xl" priority />
      {withName && (
        <span className="text-4xl md:text-5xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-primary to-primary/60">
          AnonDrop.link
        </span>
      )}
    </Link>
  );
}
