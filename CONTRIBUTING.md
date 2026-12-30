# Contributing

Thanks for your interest in Allotr. Issues and pull requests are welcome.

## Getting started

- Node 24+ (see `.node-version`). TypeScript files run directly with `node`; there is no build step.
- `npm install`, then `npm run wallets` to create testnet wallets in `.env`.
- `npm test` runs the unit and integration tests without touching the chain. `npm run typecheck` must pass too.
- Contract changes: `npm run contracts:test` (needs [Foundry](https://getfoundry.sh)).

Everything in this repository runs against **Base Sepolia** with test USDC. Never put mainnet keys or real money into a
development setup, and never commit `.env`.

## Pull requests

- Keep changes focused; one topic per pull request.
- Add or update tests for behavior changes. Code that signs or moves money needs tests for the failure paths too.
- Code, comments, error messages and docs are in English. User-facing text is translated into Turkish, German,
  Spanish, Russian, Japanese, Korean and Simplified Chinese: the panel (`apps/web/src/i18n/`), the sign-in pages and emails
  (`apps/mcp/src/auth-pages.ts`, `apps/mcp/src/emails.ts`) and API error messages (`packages/shared/src/i18n/`). The
  dictionaries are typed, so a missing key fails the typecheck; add the English text and we can help with the translations.
- The website and its documentation (allotr.xyz) aren't in this repository. If something there is wrong or your change affects it,
  say so in the issue or pull request.
- Protocol details come from primary sources (the x402 spec, EIPs, values read from the chain), not memory.

## Licensing

Libraries, the contract and examples are Apache-2.0; the hosted services (`apps/mcp`, `apps/budget-service`,
`apps/facilitator`, `apps/web`) are FSL-1.1-ALv2. See [LICENSING.md](LICENSING.md). By contributing you agree that your
contribution is licensed under the license of the part you change.

## Security

Please don't open public issues for vulnerabilities. Email `security@allotr.xyz` (see
`https://allotr.xyz/.well-known/security.txt`).

## Self-hosting

See [docs/self-hosting.md](docs/self-hosting.md).
