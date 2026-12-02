"use client";

import { useEffect, useRef, useState } from "react";
import { Info } from "lucide-react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

// An ⓘ next to a control that opens on click or tap (phones have no hover) and
// closes on any outside click. It sits beside the control, never on it, so
// tapping to read the tip can't trigger the control.
export function InfoTip({
  content,
  label = "More information",
  attachedTo,
}: {
  content: string;
  label?: string;
  // Set by ButtonWithInfo: draw the ⓘ as the right half of that button.
  attachedTo?: "outline" | "destructive";
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      const target = event.target as Element;
      if (triggerRef.current?.contains(target) || target.closest('[role="tooltip"]')) return;
      setOpen(false);
    };
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [open]);

  return (
    <TooltipProvider>
      <Tooltip open={open}>
        <TooltipTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant={attachedTo ?? "ghost"}
            size={attachedTo ? "sm" : "icon"}
            className={cn(
              attachedTo
                ? "w-9 px-0 rounded-l-none"
                : "h-4 w-4 p-0 ml-2",
              attachedTo === "outline" && "border-l-0",
              attachedTo === "destructive" && "border-l border-destructive-foreground/30",
            )}
            aria-expanded={open}
            onClick={(e) => {
              e.preventDefault();
              setOpen((o) => !o);
            }}
          >
            <Info className={cn("h-4 w-4", !attachedTo && "text-muted-foreground hover:text-foreground")} />
            <span className="sr-only">{label}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          className="max-w-[280px] text-sm break-words bg-popover border border-border shadow-md px-3 py-2 rounded-md mx-2 w-[calc(100vw-1rem)] sm:w-auto"
          sideOffset={5}
        >
          {content}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// An action button with its ⓘ joined on as one control: [ Clear chat | ⓘ ].
// Still two buttons, so tapping the ⓘ can never trigger the action.
export function ButtonWithInfo({
  info,
  variant = "outline",
  className,
  children,
  ...props
}: Omit<ButtonProps, "variant" | "size"> & { info: string; variant?: "outline" | "destructive" }) {
  return (
    <div className="inline-flex">
      <Button type="button" size="sm" variant={variant} className={cn("rounded-r-none", className)} {...props}>
        {children}
      </Button>
      <InfoTip content={info} label={`About ${typeof children === "string" ? children : "this button"}`} attachedTo={variant} />
    </div>
  );
}
