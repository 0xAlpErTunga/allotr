# Site redesign plan (allotr.xyz)

Status: built in December 2026; kept as a record of the plan. The site has changed since, so where the two differ, `apps/site` is
what counts. Owner's direction (2026-12-09):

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

5. **Visuals are not only product screens** (owner, 2026-12-09): like Stripe and MetaMask, sections mix product UI with illustrations of things that don't exist as screens. Style: **3D-looking objects** on black (glass and metal: wallet, shield, limit gate, flowing coins, the two-bar mark), lit with soft white light, a vivid state color only as a small accent. The "how it works" story stays product UI. **Update (same day, owner: "the 3D doesn't look good enough, be bolder"):** the SVG fake-3D is dropped; the homepage has **one real Three.js stage** (`src/scripts/stage3d.ts`): a fixed transparent canvas over the page places chrome coins, the mark, a shield, glass cards and a "402" cube at `data-a` anchors and moves them with scroll: in from the screen edges, spinning, falling, stretching along their speed, pulled on elastic bands that snap. Loaded after page load (~150 KB gzip), never with reduced motion or without WebGL2 (flat fallbacks stay). Type goes much bigger (headline ~10vw, outlined second line), the tools strip is a marquee with the real single-colour Claude/ChatGPT/Gemini marks (Simple Icons paths), chapter visuals enter with a short RGB glitch. Hosts in product visuals are service names ("Weather API"), never `.example`. **Round 2 (owner: "more colour, the models look like drafts, add something orbiting"):** coins carry the AI brands' own colours with their logo in relief (plus USDC blue and silver); studio-lit materials (soft-box environment, clearcoat, reeded coin edges); a cognac leather wallet with brand cards, an agent device with a lit screen, server blades, a 402 seller cube; a **solar system** section (sun = your wallet, planets = AI tools on their own limits, moons = sub-agents). Speed: the stage draws nothing while no object is on screen, lowers its resolution when frames run slow, and the header loses its backdrop blur over the canvas (it re-blurred every frame). **Round 3 (owner: "still amateur; a rotating orbit, not a solar system"):** the solar system is gone; story chapters swing in along an orbit (in from the right, out to the left) and land with a squash-and-wobble. Objects are now **modelled in Blender** (latest release, owner's decision over Spline or pre-rendered video) by `apps/site/3d/build.py` and exported as one Draco-compressed `public/3d/allotr.glb` (~240 KB); code-built shapes stay as the fallback. The site CSP allows `'wasm-unsafe-eval'` and blob workers for the decoder. **Round 4 (owner):** no AI brands on coins or the agent cards (coins are USDC, gold and silver Allotr coins; brand marks only in text, in their own colours); every 3D object comes from Blender, including a limit dial, an API box, the story wall and ring; the wallet section puts each object above its step with a longer explanation and coins travelling between them; the agent cards carry sub-agent names and budgets, the API box flips 402 → 200 when a coin drops in; story chapters come in from different sides (top, right, bottom, left, corner) instead of an orbit. **Round 5 (owner):** the 3D objects in the wallet section and the doors didn't read well → they became small HTML product cards (wallet + grant, limit check with an allowed and a refused top-up, the agent's buffer, a 402 → paid → 200 request; the doors show a task's sub-agent budgets and the seller's settlements), with USDC coins hopping between the wallet cards. The story's limit wall is a proper Blender model. Story transitions: the band's tube is rewritten in place instead of rebuilt every frame, chapters switch with a little hysteresis, and the landing animation is shorter and lighter. **Round 6 (owner):** the cards were "too plain" → they play live loops: the wallet cards follow one shared clock with the coins (`src/scripts/flowclock.ts`): the wallet pays out, the limit check allows a top-up (and later refuses one over the daily limit, in red), the agent's buffer refills, the API answers 402 → paid → 200; the active card lifts toward you with a glow. The doors play too (sub-agent shares filling until one is paused; settlements arriving with counters). The page now explains the system to newcomers: a "What is this?" section after the hero (agents buying data per request, a live request → 402 → payment → 200 exchange, x402 and USDC in plain words, the three parts of Allotr), and clearer hero, story and door copy so it doesn't read as only a limits tool. The story wall became a brick wall; story transitions are slower (about 1.7 s in, 1.1 s out). Rive was considered for the animated parts; it needs files made in the Rive editor, so it's left until someone designs them there. **Round 7 (owner: "transitions still stutter, the wall looks bad"):** two stutter causes fixed: three.js compiled each shader the first time its object became visible (the wall, ring and shield appear only in their chapter), so the stage now compiles every shader and uploads every texture once at load; and the chapter landing keyframe restarted from its start when a switch interrupted another, so chapters move with transitions only (the new one starts once the old has mostly left). The wall is replaced by a page-drawn barrier: two chrome posts with a translucent red shader field that ripples from where the coin hits. The marquee also shows the MCP, Base (brand kit "The Square"), USDC and x402 marks and no longer pauses on hover. **Round 8 (owner):** coins fly to the panel only in chapter 2 (the hops now finish well inside the chapter, so none fly into empty space while the card changes); the barrier is gone: in chapter 3 the over-limit coin hits the limit card, which lights up red and shakes (the stage toggles `.hit` on it), and the coin drops off the bottom of the screen; in chapter 4 the approved coin is paid out inside the ring instead of dropping toward the card. The weather example became a specific one: "find the 3 cheapest Istanbul → Berlin flights on Dec 20" with a "Flight search API". A new "Who gets paid" section after the story makes verified sellers and the blocklist visible: a live seller check (verified → paid, flagged by 5 accounts → blocked, not in the directory → waits for you) next to the three rules (verified sellers, a blocklist that learns, verified-only mode in Pro). **Round 9 (owner):** hero coins all turn together and alternate in depth, so they no longer pass through each other. While pinned, the story scrolls at a little under half speed with the wheel (eased, never snaps or stops; keys and touch untouched; the one-chapter-per-gesture lock tried first felt stuck) and its 3D scenes play on a clock from the moment a chapter comes in (`lp-chapter` event), so fast scrolling can't show half-played scenes. The example is now "I'm opening a café in Kadıköy; count the local businesses by sector" with a "Business data API" (aggregate counts, no personal data). Less text: short lines with the longer explanation behind "Details" (native `<details>`), shorter hero/intro/trust leads and door copy. The "What is this?" panel became an animated scene without a panel: agent and API on a wire, the request, the 402 price tag, a USDC coin flying over and the 200 answer. **Rive considered and dropped (2026-12-10):** Rive files have to be drawn in the Rive editor (they can't be generated from code) and there's no designer, so the remaining panels become code-driven scenes (SVG/CSS + the existing scripts) instead. Done for three: the seller check is a checkpoint (the agent's line runs to three sellers; the coin reaches the verified one, hits a wall before the blocklisted one and falls, waits halfway for the unknown one), the agents door a budget tree (task → three sub-agents whose rings fill; one turns amber and pauses), the sellers door coins flying from four agents into the API while the totals count up. References studied: MetaMask (huge condensed type, glossy 3D objects), Phantom (objects inside headlines), pear.no (scroll-scrubbed scenes, pixel/glitch transitions).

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

**Round 10 (owner, 2026-12-10):** hero coins can no longer pass through each other or the mark: each frame, pairs closer than their radii are pushed apart in depth (each pair keeps the side it met on, so the push grows from zero), and a coin's drawn top (with perspective) stays below the navbar; the orbit's centre moves in so it stays on screen. The hero title is scaled down on wide screens until each line fits on one row (Turkish wrapped into four rows and dropped the mark to the left edge). The story's first scene restarts when the story comes into view; the story wheel speed is 60%. The example is now medical research (sickle cell gene therapy trials, "Clinical trials API"), nothing tied to one country. The agents door is "For agent users" with an `app.allotr.xyz/mcp` chip (sellers: `facilitator.allotr.xyz`). The agent icon is a prompt in a window instead of a robot face. The shield model has a domed enamel field, a gunmetal bezel and a chrome rim. Short lines under the intro parts and trust points are one or two sentences again (details still open).

**Round 11 (owner, 2026-12-10):** the hero's first line keeps the right fifth free and the coin orbit scales with the mark, so the smaller (fitted) Turkish title isn't buried under coins. The blocklist copy says strikes are recorded automatically (a payment taken with nothing delivered, checked against the chain), not by buyers. The bento shield drops once on a clock and sits at page depth (its scroll-driven spring and z offset made it wobble while scrolling); both shields sway less. Icons are two-tone (a soft filled body under the line drawing) in lit tiles tinted by tone; "blocklist" is a ban circle and "you choose how strict" uses sliders.

**Round 12 (owner, 2026-12-10):** hero coins keep a wider clearance round the mark and stay out of the words of the first line (a coin over them moves above the line, or right of it), so "öder." / "pays." are never covered; the orbit stays centred on the mark and narrows near the edge instead of shifting. Both 3D shields hold a fixed pose (no sway) and the shield tile no longer lifts on hover, which moved the shield. Copy: the x402 note says every API used to mean a sign-up, a card and fees bigger than a one-cent request; every mention of the limit contract says nobody, Allotr included, can change it once it is on the blockchain.

**Round 13 (owner, 2026-12-10):** the numbers row is now "Allotr in numbers": four cards, each with the figure, a short title and one sentence on what it means. Hero coins fly their own paths over the title again (no rule pushes them off the words; both the jump and the gentle lift were dropped at the owner's request). On wide screens the 3D mark keeps the full-title size in every language (the fitted Turkish title made it smaller) and extends to the right of its slot. The ellipse that projected coins onto the edge of the mark's keep-out area and the navbar clamp both made coins slide; now nothing moves a coin sideways: the orbit's height is sized so its nearest point (with perspective) stays below the navbar, and coins are kept off the mark only in depth.

**Round 14 (owner, 2026-12-10):** on wide screens the hero title sits lower and a little further left. The coins no longer orbit: each one wanders on its own smooth random path (a few slow sine waves with per-coin speeds and phases) inside a box from below the navbar down past the second title line and from left of the mark to the right edge; the ceiling follows each coin's depth so nothing clamps or slides it.

