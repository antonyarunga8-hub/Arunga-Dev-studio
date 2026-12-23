# ADR-0001: Monorepo with npm workspaces

- Status: Accepted (engineering decision; no cost or external impact)
- Date: 2026-12-23

## Context
Three products (IDE, Master Prompt, Companion) share identity, permissions, design tokens and API contracts. The GitHub repository is empty.

## Decision
One repository using npm workspaces (`apps/*`, `services/*`, `packages/*`). npm is used because it is installed; pnpm is not.

## Alternatives
Multi-repo (harder to keep contracts in sync); pnpm/Turborepo (not installed; can be adopted later without restructuring).

## Consequences
Shared packages (e.g. `@arunga/permissions`) are consumed directly from source. Per-product deployment remains independent.

## Security / Cost / Migration / Approval
No cost. No migration. No approval required.
