// Countries Allotr isn't available in (server: apps/mcp/src/regions.ts). The server refuses what can't be done from there; here
// the person is told before they fill in a form or sign something.

import { createContext, useContext } from "react";
import { useT } from "./i18n/index.ts";

export type Region = "ok" | "blocked" | "unknown";

/** Whether this visitor's country is one of them. Off on the local page and on test networks. */
export const RegionContext = createContext<Region>("ok");
export const useRegionBlocked = () => useContext(RegionContext) === "blocked";

/** The country comes from DB-IP's free file, whose license asks for this link where it's used. */
export const IpCredit = () => <a href="https://db-ip.com" target="_blank" rel="noopener">IP Geolocation by DB-IP</a>;

export function RegionNotice({ where }: { where: "login" | "panel" }) {
  const r = useT().region;
  return (
    <div className="warn notice-bar region-note" role="status">
      <div className="notice-text"><b>{r.title}</b> {r[where]} {r.vpn} <span className="region-credit"><IpCredit /></span></div>
    </div>
  );
}
