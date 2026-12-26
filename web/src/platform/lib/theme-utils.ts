export type Theme = "light" | "dark";

const storageKey = "replay-theme";

export function getInitialTheme(): Theme {
  try {
    return localStorage.getItem(storageKey) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function persistTheme(theme: Theme) {
  try {
    localStorage.setItem(storageKey, theme);
  } catch {}
}
