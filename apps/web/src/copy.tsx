// One copy button for the whole panel: it says "Copied" for a moment, and a refused clipboard (insecure origin, denied
// permission) is ignored instead of throwing an unhandled rejection.
import { useEffect, useRef, useState } from "react";
import { useT } from "./i18n/index.ts";

export function CopyButton({ value, label, className }: { value: string; label?: string; className?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return;
    }
    setDone(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setDone(false), 1500);
  };
  return <button type="button" className={className} onClick={() => void copy()}>{done ? t.common.copied : (label ?? t.common.copy)}</button>;
}
