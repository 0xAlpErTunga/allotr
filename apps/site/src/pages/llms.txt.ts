// llms.txt (llmstxt.org): the list of guides for AI tools that read the docs themselves.
import type { APIRoute } from "astro";
import { docNav, docsFor } from "../lib/docs.ts";

export const GET: APIRoute = async ({ site }) => {
  const docs = await docsFor("en");
  const groups = docNav("en", docs).map((g) => `## ${g.label}\n\n${g.pages.filter((p) => p.href).map((p) => `- [${p.label}](${site!.origin}/docs/${p.slug}.md): ${docs.find((x) => x.slug === p.slug)!.entry.data.description}`).join("\n")}`);
  return new Response(`# Allotr\n\n> Payment infrastructure for AI agents: spending limits from the user's own wallet and x402 payments in USDC on Base.\n\n${groups.join("\n\n")}\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
};
