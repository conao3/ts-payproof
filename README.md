<p align="center"><img src="docs/assets/banner.png" alt="payproof: an auditable invoice agent for Canadian construction businesses" width="880"></p>
<p align="center"><strong>An invoice agent you can audit: a changed bank account waits for an independent human check</strong></p>
<p align="center"><a href="https://github.com/conao3/ts-payproof/actions/workflows/ci.yml"><img src="https://github.com/conao3/ts-payproof/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI"></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/conao3/ts-payproof" alt="License: Apache-2.0"></a> <a href="package.json"><img src="https://img.shields.io/badge/Node-%3E%3D26.12.0-339933" alt="Node >=26.12.0"></a> <a href="https://github.com/conao3/ts-payproof/stargazers"><img src="https://img.shields.io/github/stars/conao3/ts-payproof?style=flat" alt="GitHub stars"></a></p>
<p align="center"><a href="#quick-start">Quick start</a> | <a href="#how-it-works">How it works</a> | <a href="#audit-and-recovery">Audit and recovery</a> | <a href="#license">License</a></p>
<h1>payproof</h1>

Autonomous invoice agents risk wiring construction payouts to fraudulent accounts whenever an incoming invoice email changes a supplier's bank details. `payproof` is an auditable invoice payment agent for Canadian construction businesses (built for the Agents in Context Toronto MongoDB Hackathon, "Agents You Can Audit" track) that checks every extracted payout against the saved supplier record in MongoDB Atlas and holds changed bank accounts for independent two-person verification.

## Quick start

Requires Node.js `>=26.12.0`, `pnpm`, a MongoDB Atlas connection string, and LLM API credentials configured in your environment. All disbursements execute against the local simulated payment ledger (`apps/mock-payment/`).

```bash
pnpm install
pnpm run dev
```

### Approval path comparison

| Invoice scenario                                | Automated extraction                                              | Required human approval                                                      | Payment instruction lock    |
| ----------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------- |
| Bank account matches saved supplier record      | Tool-calling LLM extracts fields and matches MongoDB Atlas record | Single approver                                                              | 11-field SHA-256 hash       |
| Bank account differs from saved supplier record | Flagged as account change and placed on hold                      | Approver 1 verifies supplier via saved contact channel; Approver 2 signs off | Exact 11-field SHA-256 hash |

## How it works

1. **Extract**: a tool-calling LLM parses incoming invoice details into structured payout fields.
2. **Compare**: `payproof` checks the destination bank account against the saved supplier record stored in MongoDB Atlas.
3. **Gate**:
   - Matching accounts route to a single human approver.
   - Changed accounts stay blocked until one human approver confirms the bank change through a previously saved supplier contact channel and a second, independent approver signs off on the exact 11-field SHA-256 payment instruction hash.
4. **Dispatch**: approved instructions execute against the simulated payment ledger.

### Workspace layout

| Path                | Role                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `packages/core`     | Shared domain models, 11-field payment instruction hashing, and audit chain verification |
| `apps/api`          | Backend API, LLM extraction pipeline, MongoDB Atlas persistence, and approval workflows  |
| `apps/mock-payment` | Simulated payment ledger with idempotent dispatch resolution                             |
| `apps/web`          | Reviewer web interface for invoice triage, verification, and audit inspection            |
| `proofs/`           | Formal invariants and safety proofs for approval gating and state transitions            |

## Audit and recovery

- **Tamper-evident audit chain**: every state transition and approval event is linked in a SHA-256 hash chain (`Invoice.auditChain`) that is verified on read.
- **Lease-based extraction recovery**: extraction leases expire automatically after 10 minutes so crashed or stalled workers never leave an invoice permanently locked.
- **Idempotent payment reconciliation**: uncertain payment dispatches resolve idempotently against the simulated payment ledger in `apps/mock-payment/`, preventing duplicate payouts after timeouts or restarts.

## License

Licensed under the [Apache License 2.0](LICENSE).
