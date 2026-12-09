# Site redesign plan (allotr.xyz)

Status: plan, not started. Owner's direction (2026-12-09):

- **Homepage** = a mix: a scroll-driven story (like Phantom's homepage) **and** product-first visuals (like MetaMask's).
- **Every other page** = product-first only (MetaMask / Stripe style): product visuals with short copy, no long scroll scenes.
- **Theme stays ours:** black, monochrome. No colorful gradients or brand rainbow.
- **No panel screenshots.** The panel will be redesigned later; the site uses product visuals drawn for the site, which then become the panel's target look.

The problem today: pages read like documents. Most ideas are explained in paragraphs; visuals support the text instead of carrying it.

## 1. Principles

1. **The visual carries the idea, the text names it.** Every section = one headline (≤ 8 words), at most two sentences, one visual. Anything longer moves to the docs, linked with "How it works →".
2. **Show the product, not metaphors.** The main visuals are drawn product parts (wallet card, limit meter, approval card, payment row, agent tree). Abstract isometric art and decorative diagrams go away or shrink.
3. **One scroll story per site, on the homepage.** Inner pages don't pin or scrub; they reveal content gently while you scroll.
4. **Monochrome with depth.** Black ground, layered greys, white as the only accent. Depth comes from light (soft white glows, thin highlights on card edges, grain) and layering, not color.
5. **Real facts only.** Numbers on the site are ones we can back up (fee rates, measured times, contract address on the explorer). No invented stats or customer logos.
6. **Fast and accessible.** Everything readable without JS and with reduced motion. No video; any 3D is lazy-loaded with a static fallback.

## 2. Visual language

### Tokens (shared with the panel later)
- Ground `#000`, surfaces `#0A0B0D` / `#111317` / `#17191E`, lines `#1F2228` / `#2A2E36`.
- Text `#F4F4F5` (primary), `#A1A1AA` (secondary), `#71717A` (muted); checked against 4.5:1 on each surface.
- Accent = white. State colors exist only **inside product visuals** and muted (desaturated green for "paid", amber for "waiting"), always next to an icon + a word.
- Radius 12 (cards), 20 (product frames), 999 (pills). Card edge: 1px line + a 1px inner top highlight.
- Light: one soft radial white glow behind the hero visual (≤ 8% opacity), a fine grain overlay on large surfaces, a slow light sweep on the hero product frame.

### Type
- Keep Inter (body, UI). Headings: Inter Display weights / tighter tracking, or a second family to decide (see §8).
- Scale: display 80/88 (homepage hero), 56 (inner page hero), 44 (section), 24 (card title), 17 (body), 14 (UI text in visuals), 12 (labels, mono).
- Turkish runs ~15–25% longer: every headline is checked in both languages at 375 px.

### The mark as a motif
The logo's two bars (limit and spent) become the site's signature: the limit meter in visuals, section dividers, the loading state of the scroll story, the closing 3D mark. One shape repeated is what makes the site feel like one brand.

### Icons
One custom set, 1.5px stroke, 20px grid, ~16 icons: wallet, limit, shield, check, clock, pause, stop, agent, tree, receipt, key, globe, code, bell, chain, refund. Inline SVG, `currentColor`.

### Product visual kit (drawn in HTML/CSS, not images)
Each is an Astro component with fixed sample data from the dictionary, animatable parts marked with `data-*` hooks:

| Component | Shows | Used on |
|---|---|---|
| `ChatPanel` | an AI tool chat: task + budget, tool lines, "paid ✓" | home hero, story |
| `WalletCard` | agent wallet: buffer balance, today's limit meter, last payments | home hero, agents |
| `LimitMeter` | the two-bar meter: limit vs spent, animated fill | everywhere |
| `PaymentRow` / `ReceiptToast` | seller, amount, status, tx link | hero, story, sellers |
| `ApprovalCard` | "Approve 1.20 USDC to data.example?" + Approve / Decline | story, agents |
| `GrantCard` | daily / total limit, expiry, Revoke | story, agents |
| `AgentTree` | orchestrator → sub-agents with shares and meters | agents, bento |
| `AlertRow` | "researcher-2 paused: 3 rejections in 10 min" | bento, agents |
| `SettlementFeed` | seller side: settlements with fee per row | sellers |
| `CodeCard` | middleware snippet with copy button | sellers, docs |
| `DirectoryBadge` | "verified seller" badge + domain | bento, sellers |

These are the panel's future look too: build them with the shared tokens so the panel redesign can reuse the CSS.

## 3. Motion system

- Library: **GSAP + ScrollTrigger** and its plugins; richer options in §8.
- Only `transform` and `opacity` animate. No layout properties, no scroll-jacking (native scroll speed is kept; pinned sections scrub with the scroll).
- Kinds of motion:
  1. **Story scrub** (homepage only): one pinned section, the product frame changes state as you scroll.
  2. **Reveal**: content rises 16px + fades in once, 400 ms, staggered 60 ms.
  3. **Live loops** inside visuals (meter fill, a new payment row, a typing dot): only while on screen, paused off screen.
  4. **Hover depth**: product frames tilt ≤ 3° with the pointer on desktop.
- Reduced motion: no pinning, no loops; every story state is shown as a stacked static card.
- Mobile (< 768px): no pinning; the story becomes a horizontal swipe of cards or stacked cards.

## 4. Homepage (scroll story + product)

Target: understood in 30 seconds of skimming. About 8 sections, ~350 words total (today well over 1,000).

1. **Hero (product-first).**
   - Headline (≤ 8 words): e.g. "Your AI pays. You set the limits."
   - One sentence: budget from your own wallet, limits on-chain, big payments wait for you.
   - Two buttons: "Start on testnet" / "I sell an API".
   - Visual: a large composed product scene: `ChatPanel` in the middle, `WalletCard` behind it at left, a `ReceiptToast` sliding in at right. Soft glow and light sweep behind. The chat plays once on load (task → paid ✓), then the meter ticks.
2. **Works-with strip.** Single-color logos: Claude, ChatGPT, Gemini, "any MCP client"; then Base · USDC · x402. Official assets, per each brand's guidelines.
3. **The scroll story (Phantom-like, pinned).** A centered product frame and a big chapter title that changes; a progress rail made of the two-bar mark on the side.
   1. "Set a budget once." → `GrantCard` builds itself: 5 USDC a day, 20 total, 90 days. Signature, no ETH.
   2. "Your AI pays on its own." → `ChatPanel` → `paid_fetch` → `PaymentRow` "0.01 USDC ✓", meter moves.
   3. "Every payment checks your limits." → `LimitMeter` fills; an over-limit attempt bounces ("refused on-chain").
   4. "Big payments wait for you." → `ApprovalCard` slides up like a notification; Approve pressed → paid.
   5. "Stop everything with one signature." → Revoke on `GrantCard`; buffer refunds to "Your wallet".
   Each chapter: title + one line. Mobile/reduced motion: five stacked cards.
4. **"Your money stays in your wallet."** Big statement + a simple animated line: Your wallet → limit (contract) → small agent wallet → sellers. Link: "See the contract on Basescan" (address read from the network registry, not hard-coded).
5. **Product grid (bento, 6 tiles, live mini visuals).** Sub-agent budgets (`AgentTree`), on-chain limits (`LimitMeter`), approvals (`ApprovalCard` mini), unusual-behavior alerts (`AlertRow`), verified sellers (`DirectoryBadge`), any AI tool (`ChatPanel` mini with three tool names). Title + one line each.
6. **Numbers.** Four large figures, each with a one-line caption: 0.25% (fee on what your agent spends), 0 ETH (needed by you or your agents), 1 signature (to stop), ~1 s (a top-up through the relay, measured). Only figures we can defend.
7. **Two doors.** Two large cards: "For agent builders" / "For API sellers", each with a mini visual and one line → `/agents`, `/sellers`.
8. **Closing.** The 3D two-bar mark, one line, "Open the app" button. Footer.

Moved out of the homepage: "why" list, the server-vs-chain comparison (→ `/agents` + docs/security), "works offline" block (→ one bento tile or docs), principles list (→ docs/security).

## 5. Inner pages (product-first, MetaMask / Stripe style)

One shared template, no pinned scenes:

- **Hero split:** left headline (≤ 8 words) + one sentence + buttons; right a large product visual.
- **Feature rows:** alternating visual / text rows, each a product component with one headline and two sentences, plus a "Learn more →" docs link.
- **"Start in 3 steps":** three cards with numbers and a mini visual.
- **Summary band:** price or key figures.
- **FAQ accordion** (native `<details>`), then the closing CTA.

Per page:
- **/agents:** hero `WalletCard` + `ChatPanel`; rows: budget from your wallet (`GrantCard`), sub-agents (`AgentTree`), approvals and alerts (`ApprovalCard`, `AlertRow`), works with your AI tool (three client cards), you can always stop (revoke + refund); 3 steps (connect wallet → give a grant → add the MCP URL to your AI tool); fee summary; FAQ.
- **/sellers:** hero `SettlementFeed` + `CodeCard`; rows: no crypto burden, fees only on success, verified seller listing, webhooks; 3 steps (key → payment address → add middleware); price example (1,000 settlements); FAQ.
- **/pricing:** plan cards (Pay as you go / Pro), the fee calculator restyled as a product widget, facilitator pricing, FAQ.
- **/docs:** stays text-first (it is the reference), restyled: left nav, right "on this page", better code blocks (`CodeCard`), callouts. Long explanations removed from marketing pages land here.
- **/terms, /privacy, 404:** typography refresh only.

## 6. Content rules

- Headline ≤ 8 words, section text ≤ 2 sentences, button ≤ 3 words.
- Every default that users can change keeps "default …, you can change it" (existing rule).
- Both languages are written together; the `Dict` type keeps keys in sync. Turkish is checked for length at 375 px.
- No "untested" wording on public pages (existing rule).
- Network values (contract address, USDC, chain, explorer) come from `@allotrxyz/shared` networks, so the mainnet switch changes them in one place.

## 7. Quality bar

- Lighthouse mobile: Performance ≥ 90, Accessibility 100, SEO 100. LCP < 2.0 s, CLS < 0.05.
- JS: homepage ≤ ~60 KB gzipped (GSAP + scenes), inner pages ≤ ~25 KB, docs ≈ 5 KB (as now).
- All text real HTML (SEO, translation, screen readers); visuals have `aria-hidden` or a text alternative.
- Checked at 375 / 768 / 1280 / 1440, both languages, reduced motion, keyboard only.

## 8. Decisions

Decided by the owner (2026-12-09):

1. **Heading font:** Inter stays (the owner likes it). A display face for headings may be compared side by side on the kit page (P0) before the homepage; switch only if it is clearly better.
2. **Animation:** richer, with **option B** (decided 2026-12-09): GSAP and its plugins everywhere, Three.js for one lazy-loaded 3D moment on the homepage. Rive later if a motion designer joins.
3. **Third-party logos** (Claude, ChatGPT, Gemini …) are used in the works-with strip and the client cards. Each brand's official asset and guidelines are checked when they are added (single-color versions on our black, no altered marks, "works with" wording, no implied endorsement).
4. **State colors:** small touches inside product visuals: green "paid", amber "waiting", red "refused / paused", blue "info" (red and blue added by the owner the same day). **Vivid** text, icons and fills on faint backgrounds (owner chose vivid over muted after a side-by-side comparison). Always next to an icon + a word. The site itself stays black and white.

### Richer animation: the options

- **A. GSAP with all its plugins** (already a dependency; every plugin has been free since 3.13): MorphSVG (shapes turning into each other: the two-bar mark becoming a meter, a card becoming a notification), Flip (a card moving smoothly into a new layout), DrawSVG / MotionPath (money moving along a line), SplitText (headlines). Everything stays HTML/SVG, written in code, small.
- **B. A + Three.js for one 3D moment**, loaded only on the homepage and only after the page is visible: e.g. the 3D two-bar mark lit and turning with the scroll in the closing, or the "money stays in your wallet" scene in depth. ~150 KB more JS on that page; static image fallback for reduced motion / weak devices.
- **C. Rive (or Lottie)** for illustrated, character-like motion. Needs the animations drawn in Rive's own editor (or After Effects for Lottie) by a designer; code only plays the file. Worth it later if a motion designer joins.

Chosen: **B**. Rive is welcome too (owner, 2026-12-09) once there is someone to draw the animations in Rive's editor (the owner or a hired motion designer); the code side is small (the Rive web player, loaded only in the sections that use a `.riv` file, with a static fallback). Places it would add the most: the hero product scene and the story chapters' transitions.

## 9. Phases

1. **P0 Foundations:** tokens, type scale, icon set, product visual kit (§2) as Astro components; a kit page at `/_kit` (not linked, `noindex`) to review every component in both languages.
2. **P1 Homepage:** hero, story, bento, numbers, doors, closing; dictionary rewrite (EN + TR).
3. **P2 Inner pages:** template + /agents, /sellers, /pricing.
4. **P3 Docs restyle + legal/404.**
5. **P4 QA:** Lighthouse, devices, languages, reduced motion; then ship.
6. **With the mainnet launch:** testnet banners and "opens on mainnet" notes go; network values switch through the registry.

Afterwards: the panel redesign reuses P0's tokens and product kit.

## 10. Found while planning

- `apps/site/src/pages/[...locale]/index.astro` and `agents.astro` link the contract as `0xa8307F9b…` (the 2026-11-27 deployment). The live contract is `0x57E79Ad0…`. Fix now, and in the redesign read it from the network registry.
