// A seller's new rules (rules.ts) are only watched for the first ten paid answers of an endpoint. One that an answer breaks in that
// time was wrong about the API (it was proposed from a test call or two) and is dropped; what is left counts from then on, and only
// then can it keep a buyer from being charged. Without this, rules made from one test call refused 41 of 100 honest answers of six
// public APIs.
//
// Kept on disk per endpoint and per set of rules: a restart doesn't start over, changed rules do. The entries are never tidied up:
// an old one that is gone would put rules that have proven themselves back on trial, and there are a few hundred bytes per listing.

import { createHash } from "node:crypto";
import type { LiveApi } from "./app.ts";
import type { SellRoute } from "./listing.ts";
import { brokenRule, type AnswerRule } from "./rules.ts";
import type { ProxyStore } from "./store.ts";

export const WATCHED = 10;
const LOADED = 2_000;
type Trial = { seen: number; rules: AnswerRule[] };

export function createTrials(o: { store: Pick<ProxyStore, "trial">; now: () => number; log: (m: string) => void }) {
  const loaded = new Map<string, Trial>();
  const of = (api: LiveApi, route: SellRoute): [string, Trial] => {
    const id = `${api.id} ${route.path} ${createHash("sha256").update(JSON.stringify(route.rules)).digest("base64url").slice(0, 22)}`;
    let t = loaded.get(id);
    if (!t) {
      t = o.store.trial<Trial>(id) ?? { seen: 0, rules: route.rules! };
      if (loaded.size >= LOADED) loaded.delete(loaded.keys().next().value!);
      loaded.set(id, t);
    }
    return [id, t];
  };
  return {
    /** The rules that count today. */
    active(api: LiveApi, route: SellRoute): readonly AnswerRule[] {
      if (!route.rules?.length) return [];
      const [, t] = of(api, route);
      return t.seen >= WATCHED ? t.rules : [];
    },
    /** After a paid answer. */
    sold(api: LiveApi, route: SellRoute, query: readonly (readonly [string, string])[], answer: Uint8Array) {
      if (!route.rules?.length) return;
      const [id, t] = of(api, route);
      if (t.seen >= WATCHED) return;
      const value = JSON.parse(new TextDecoder().decode(answer)) as unknown;
      const rules = t.rules.filter((r) => !brokenRule(value, [r], query, o.now()));
      if (rules.length < t.rules.length) o.log(`${api.slug}${route.path}: ${t.rules.length - rules.length} rule(s) dropped, a paid answer didn't keep them`);
      const next = { seen: t.seen + 1, rules };
      loaded.set(id, next);
      o.store.trial(id, next, o.now());
    },
  };
}
