# AGENTS.md

`payproof` is an auditable invoice-review and payment-authorization web application. All business, supplier, and invoice fixtures are synthetic. The payment ledger is simulated over HTTP, while MongoDB Atlas and the configured tool-calling language model are real external dependencies. Always fail closed when required configuration or external services are unavailable, and never log or commit secrets.

## Stack and boundaries

- Runtime and build: Node 26, TypeScript (ESM), pnpm workspaces, Vite+ (`vite-plus`), and Nix (`flake.nix`).
- Backend: Hono, Apollo Server GraphQL (`/api/graphql`), read-only ElevenLabs/LLM voice Q&A (`/api/voice`), MongoDB Node driver, and Zod validation at every external boundary.
- Frontend: React 19, React Aria Components, Tailwind CSS v4, Lucide icons, and Apollo Client.
- Keep `apps/mock-payment` decoupled from `apps/api` internals; share pure domain types and cryptographic helpers through `packages/core`.
- Commit `schema.graphql` as the GraphQL source of truth; generated resolver and client types are ignored in Git and regenerated during checks.

## Language and style

- Write all source code, UI text, error messages, documentation, and commit messages in English.
- Do not use middle dots (`U+00B7`, `U+30FB`) or em dashes (`U+2014`) in prose, titles, UI strings, or comments.
- Use lowercase `payproof` for the project display name while preserving code identifiers such as `PayProofError`.
- Keep credentials, `.env`, and local scratch outputs untracked.

## Validation

- Standard check (GraphQL codegen, formatting, type-aware lint, typecheck, and unit/protocol/UI/PBT tests): `nix develop --command vp run check`
- Flake formatting and package build: `nix fmt -- --fail-on-change` and `nix build --no-link` (or `nix flake check`)
- Live Atlas concurrency and transaction suite (requires `MONGODB_URI`): `nix develop --command pnpm test:atlas`
