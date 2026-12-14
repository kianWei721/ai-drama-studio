# ai-drama-studio

[中文](./README.md) | English

**A dual-cockpit AI comic-drama and short-film studio: Storyboard-as-Canvas, Animatic Pre-vis First, Pinned Precision Render.**

One script, two synchronized workspaces: **Story Studio** gives solo creators a fast, linear storyboard-to-video flow, while **Pro Canvas** unlocks node-level version pinning (`rev` / `dirty` / `pinned`) and surgical re-rendering for production studios. Built **CN-First** (`CN Cell`) with a **Shared-Nothing** dual-region architecture ready for **Global expansion** (`Global Cell`), and open export pipelines with zero cloud lock-in.

---

## Key Capabilities

1. **One Script, Dual Cockpits (Plan ⇄ Stage)**: Unidirectional projection from Story Studio (Plan) to Pro Canvas (Stage), with pointer-only reflection back to shots. Editing dialogue or storyboards marks only affected nodes `dirty` and never deletes historical artifacts.
2. **Animatic Pre-vis Before Expensive Video Renders**: Enforce deterministic shot-count budgets and exact 0%-drift duration normalization; validate pacing first with low-cost keyframes and Ken Burns motion; inspect transparent pre-run compute quotes (tiered by engine and reference count) before spending credits.
3. **Cross-Engine Character Bible & Director Presets**: Maintain per-production Characters, Wardrobe Variants with multi-image references, Looks, Places, and Props, paired with proven visual-craft director presets via a four-section prompt engine.
4. **Zero Cloud Lock-In**: One-click export of **MP4 + Apple FCPXML 1.10 + SRT** bundles ready for final finishing in DaVinci Resolve, Adobe Premiere Pro, Jianying, or CapCut.

---

## Documentation

| Document | Scope |
|---|---|
| [`docs/01-PRODUCT-CHARTER.md`](docs/01-PRODUCT-CHARTER.md) | Product charter: positioning, personas, differentiators, dual-cockpit UX, and cost model |
| [`docs/02-ARCHITECTURE-CN-FIRST.md`](docs/02-ARCHITECTURE-CN-FIRST.md) | CN-first dual-region Cell architecture, ADRs, Plan → Stage projection, and architectural guardrails |
| [`docs/03-DOMAIN-AND-CONTRACTS.md`](docs/03-DOMAIN-AND-CONTRACTS.md) | Authoritative naming, entities & schema boundaries, `kind × intent` matrix, dual ledger & 3-layer idempotency, 4 regional ports |
| [`docs/04-MVP-ROADMAP-AND-COMPLIANCE.md`](docs/04-MVP-ROADMAP-AND-COMPLIANCE.md) | Verification gates, Phase 1 CN MVP roadmap, Phase 2 Global roadmap, and CN / Global compliance matrix |
| [`docs/prd/01-PRD-AI-DRAMA-STUDIO.md`](docs/prd/01-PRD-AI-DRAMA-STUDIO.md) | Full Phase 1 Product Requirements Document (PRD) |
| [`docs/ui-ux/01-UI-UX-DESIGN-SPEC.md`](docs/ui-ux/01-UI-UX-DESIGN-SPEC.md) | UI/UX design specification and Editorial Film Studio visual system |
| [`docs/engineering/`](docs/engineering/) | Database DDL & invariants, coding standards, local dev & deployment, testing & CI gates |
| [`AGENTS.md`](AGENTS.md) | Engineering conventions, naming rules, and local verification commands |

---

## Architecture Overview

```text
React 19 + Vite + @xyflow/react + Zustand + TanStack Query   apps/web
NestJS + Fastify (Modular Monolith API & SSE)                apps/api
BullMQ + FFmpeg CLI (Async Generation, Animatic & Export)    apps/worker
PostgreSQL 16/17 + Drizzle ORM; Redis 7                      packages/db
S3-compatible BlobStore (OSS/TOS in CN, Cloudflare R2 Global) packages/adapters-region
4 Pluggable Regional Ports:
  VendorAdapterRegistry / CompliancePipeline / ContentLabeler / PaymentProvider
```

- **Shared Code, Isolated Data**: `CN Cell` and `Global Cell` run completely isolated databases, Redis caches, object stores, and user accounts (Shared-Nothing).
- **Zero Region Branching in Core Domain**: All regional differences live strictly inside the 4 pluggable ports; engine routing is fail-closed with zero cross-region silent fallback.
- **Compliance by Design**: Synchronous input pre-check, asynchronous output review, and explicit + implicit AI-generated content labeling (GB 45438-2025 in CN; C2PA / EU AI Act Art. 50 / GDPR / MoR interfaces reserved for Global).

---

## Project Status

- **M1 (End-to-End Closed Loop)**: Completed — Story split, node projection, transparent quote, 3-layer idempotent billing, SSE progress, and MP4/FCPXML/SRT export.
- **M2 (Assets & Animatic)**: Completed — Character Bible & Variants, reference image uploads, Looks/Places/Props, director presets, inline shot editing with `pinned` protection, Ken Burns Animatic export, and worker terminal-failure refund safety net (18 tenant+region isolated tables, 49 passing integration & E2E tests).
- **M3 (Precision Render Beta)**: Implemented & verified — Batch scheduling & cancel-with-refund, cookie auth & 3-role RBAC (`owner`/`editor`/`reviewer`), live balance/ledger drawer, 9:16 portrait export, `rev` artifact history, and `shot_cast` persistence (23 tenant+region isolated tables).

---

## Local Development & Verification

Prerequisites: Node.js `>= 24.12.0`, Docker (PostgreSQL 16 + Redis 7), and FFmpeg.

```powershell
# Start local PostgreSQL 16 & Redis 7 (127.0.0.1:15432 & 127.0.0.1:16379)
docker compose -f deploy/docker-compose.yml up -d --wait

# Install dependencies, run workspace gates, and run reproducible deploy + restart verification
npm.cmd ci
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test
npm.cmd run verify:deploy

# Launch full local demo stack (API + Worker + Web, zero external API calls)
$env:USE_MOCK_ENGINES = "true"
npm.cmd run dev:studio
```

See [`docs/engineering/03-LOCAL-DEV-AND-DEPLOYMENT.md`](docs/engineering/03-LOCAL-DEV-AND-DEPLOYMENT.md) and [`docs/engineering/05-CANVAS-BENCHMARK-BASELINE.md`](docs/engineering/05-CANVAS-BENCHMARK-BASELINE.md) for deployment troubleshooting and canvas benchmark baseline.
