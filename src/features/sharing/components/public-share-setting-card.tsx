"use client";

import { Check, ChevronDown, SlidersHorizontal } from "lucide-react";
import { useId, type ReactNode } from "react";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Localized } from "@/features/i18n/i18n-provider";

/** Keeps the first decision short: everything optional stays folded until it is wanted. */
export function ShareSettingDisclosure({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) {
  return (
    <details className="group min-w-0">
      <summary className="flex min-h-11 min-w-0 cursor-pointer list-none items-center gap-2.5 rounded-lg bg-muted/70 px-3 py-3 text-base font-semibold marker:hidden hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
        <SlidersHorizontal aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span>
          <Localized value={title} />
        </span>
        <ChevronDown
          aria-hidden="true"
          className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      <div className="min-w-0 divide-y [&>section]:border-t-0 [&>section]:py-5 [&>section:last-child]:pb-1 [&>section>h3]:text-base [&>section>h3]:leading-6 [&>section>h3]:font-semibold">
        {children}
      </div>
    </details>
  );
}

export function ShareSettingSection({ children, title }: { children: ReactNode; title: string }) {
  return (
    <section className="min-w-0 space-y-3.5">
      <h3 className="text-base leading-6 font-semibold">
        <Localized value={title} />
      </h3>
      {children}
    </section>
  );
}

export function ShareSettingOption({
  checked,
  label,
  onCheckedChange,
}: {
  checked: boolean;
  label: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  const checkboxId = useId();

  return (
    <>
      <button
        aria-pressed={checked}
        className={`flex min-h-11 min-w-0 items-center rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 min-[1200px]:hidden ${
          checked
            ? "border-primary/60 bg-primary/10 text-foreground"
            : "bg-background hover:bg-muted/50"
        }`}
        onClick={() => onCheckedChange(!checked)}
        type="button"
      >
        <span className="flex-1 text-sm leading-5 font-normal text-pretty">
          <Localized value={label} />
        </span>
        {checked && <Check aria-hidden="true" className="ml-1.5 size-4 shrink-0 text-primary" />}
      </button>
      <div className="hidden min-h-11 min-w-0 items-center gap-2 min-[1200px]:flex">
        <Checkbox
          checked={checked}
          id={checkboxId}
          onCheckedChange={(value) => onCheckedChange(value === true)}
        />
        <Label
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center leading-5 font-normal"
          htmlFor={checkboxId}
        >
          <Localized value={label} />
        </Label>
      </div>
    </>
  );
}
