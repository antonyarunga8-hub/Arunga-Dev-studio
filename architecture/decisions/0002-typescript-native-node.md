# ADR-0002: TypeScript executed natively by Node.js 26 for the API

- Status: Accepted
- Date: 2026-12-23

## Context
Node 26 strips TypeScript types natively. A build step for the API adds tooling and failure modes.

## Decision
The API is written in "erasable" TypeScript (no enums, no parameter properties, explicit `.ts` import extensions) and runs directly with `node`. `tsc --noEmit` provides type checking. Tests use the built-in `node:test` runner with Supertest.

## Alternatives
tsx/ts-node (extra dependency); compile with tsc to dist (extra step); Vitest for the API (acceptable later; node:test avoids a dependency now). The web app uses Vite's own TypeScript pipeline.

## Consequences
Requires Node >= 23.6 (enforced in `engines`). Hosting must provide a recent Node.

## Security / Cost / Migration / Approval
No cost. No approval required.
