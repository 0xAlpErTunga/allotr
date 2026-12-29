// Every guide as plain Markdown, next to its page: /docs/agents.md
import type { APIRoute } from "astro";
import { locales, defaultLocale, localeOf } from "../../../i18n/index.ts";
import { docsFor, plainMarkdown } from "../../../lib/docs.ts";

export async function getStaticPaths() {
  const out = [];
  for (const l of locales) for (const doc of await docsFor(l)) out.push({ params: { locale: l === defaultLocale ? undefined : l, slug: doc.slug } });
  return out;
}
export const GET: APIRoute = async ({ params, site }) => {
  const doc = (await docsFor(localeOf(params.locale))).find((x) => x.slug === params.slug)!;
  return new Response(plainMarkdown(doc, site!.origin), { headers: { "content-type": "text/markdown; charset=utf-8" } });
};
