import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/features/i18n/i18n-provider";
import { BrandMark } from "@/features/landing/brand-logo";

export function TripReturnButton({
  label,
  onClick,
}: {
  label: "Back to home" | "Back to Trips";
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <Button
      aria-label={t(label)}
      title={t(label)}
      className="-ml-1 size-11 shrink-0 p-0"
      data-i18n-aria-label={label}
      onClick={onClick}
      variant="ghost"
    >
      <ArrowLeft aria-hidden="true" className="size-4 min-[1200px]:hidden" />
      <span className="hidden min-[1200px]:flex [&>svg]:h-6 [&>svg]:w-9">
        <BrandMark />
      </span>
    </Button>
  );
}
