// Which panel (agents or sellers) an account gets. Most people need only one of the two, so:
//   - a new account is asked once what it came for (unless it opened one of the panels directly, e.g. from the sellers page),
//   - the switch in the top bar is shown only to accounts that use both (and to admins),
//   - everyone else finds the other panel in the profile menu.
// The last used panel is remembered in the browser, per account: on a shared browser the next account isn't sent to it.

export type Panel = "agents" | "sellers";
export type Uses = { agents: boolean; sellers: boolean }; // from the server: what the account has set up, on any device
export type Remembered = { account: string; space: Panel };

const KEY = "allotr.panel";

export function readRemembered(): Remembered | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Remembered> | null;
    return v && typeof v.account === "string" && (v.space === "agents" || v.space === "sellers") ? { account: v.account, space: v.space } : null;
  } catch {
    return null; // browser storage off or unreadable
  }
}
export function remember(account: string, space: Panel) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ account, space }));
  } catch { /* browser storage off: fine */ }
}

/** The panel to open when the address doesn't say which; null = ask. */
export function homeOf(account: string, uses: Uses, last: Remembered | null): Panel | null {
  if (last?.account === account) return last.space;
  if (uses.agents) return "agents";
  return uses.sellers ? "sellers" : null;
}
export const showSwitch = (uses: Uses, admin?: boolean) => !!admin || (uses.agents && uses.sellers);
