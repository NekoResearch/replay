import { ChevronLeft, ChevronRight } from "lucide-react";

import { Button } from "@/components/ui/button";

export type TablePaginationProps = {
  hasPrevious: boolean;
  hasNext: boolean;
  loading?: boolean;
  onPrevious: () => void;
  onNext: () => void;
};

export function TablePagination({
  hasPrevious,
  hasNext,
  loading = false,
  onPrevious,
  onNext,
}: TablePaginationProps) {
  return (
    <div className="mt-6 flex items-center justify-end gap-2">
      <Button
        className="h-9"
        disabled={!hasPrevious || loading}
        onClick={onPrevious}
        variant="outline"
      >
        <ChevronLeft aria-hidden="true" className="size-4" />
        Previous
      </Button>
      <Button
        className="h-9"
        disabled={!hasNext || loading}
        onClick={onNext}
        variant="outline"
      >
        Next
        <ChevronRight aria-hidden="true" className="size-4" />
      </Button>
    </div>
  );
}
