import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Custom theme tokens (styles.css @theme inline) that tailwind-merge doesn't
// recognize by default. Without these declarations, tailwind-merge mis-classifies
// them as text colors (for font-sizes) and drops them during cn() merges.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": ["text-hint"],
      "font-family": ["font-heading"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
