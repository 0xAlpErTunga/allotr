// Empty states: a small line drawing in the site's style, the message, and at most one action.
import type { ReactNode } from "react";

export type EmptyKind = "grants" | "activity" | "approvals" | "settlements" | "search";

// 96 × 56 drawings: faint outlines with one bright part, like the site's mini visuals.
const ART: Record<EmptyKind, ReactNode> = {
  // a grant: the limit bar and the part spent so far
  grants: (
    <>
      <rect className="e-dim" x="8" y="12" width="80" height="12" rx="6" />
      <rect className="e-hi" x="8" y="12" width="30" height="12" rx="6" />
      <rect className="e-dim" x="8" y="34" width="52" height="8" rx="4" />
      <rect className="e-dim" x="66" y="34" width="22" height="8" rx="4" />
    </>
  ),
  // a feed: rows with an amount on the right
  activity: (
    <>
      {[10, 26, 42].map((y, i) => (
        <g key={y}>
          <circle className={i === 0 ? "e-hi" : "e-dim"} cx="12" cy={y + 3} r="3" />
          <rect className="e-dim" x="22" y={y} width={[38, 30, 44][i]} height="6" rx="3" />
          <rect className={i === 0 ? "e-hi" : "e-dim"} x="74" y={y} width="14" height="6" rx="3" />
        </g>
      ))}
    </>
  ),
  // nothing waiting: a ticked ring
  approvals: (
    <>
      <circle className="e-dim" cx="48" cy="28" r="20" />
      <path className="e-hi" d="m39 28 6 6 12-13" />
    </>
  ),
  // a receipt
  settlements: (
    <>
      <path className="e-dim" d="M30 6h36v44l-6-4-6 4-6-4-6 4-6-4-6 4z" />
      <path className="e-hi" d="M38 18h20" />
      <path className="e-dim" d="M38 27h20M38 36h12" />
    </>
  ),
  // no match for a filter
  search: (
    <>
      <circle className="e-dim" cx="44" cy="25" r="14" />
      <path className="e-hi" d="m55 36 11 11" />
    </>
  ),
};

export function Empty({ kind, children, action }: { kind: EmptyKind; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty art">
      <svg viewBox="0 0 96 56" width="96" height="56" fill="none" aria-hidden="true">{ART[kind]}</svg>
      <p>{children}</p>
      {action}
    </div>
  );
}
