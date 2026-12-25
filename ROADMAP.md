# Roadmap

Unified AI System is a **governed AI client & agent gateway**: one
self-hosted surface that issues virtual keys and budgets, governs local AI
clients (Claude Code, Cursor, Codex, Cline), aggregates MCP tool traffic,
and keeps provider calls explicit and audited.

This roadmap describes direction, not a promise of dates. Items move forward
when implementation, tests, documentation, and relevant independent evidence
support them.

## Now: v0.8.0 — Core maintenance and evidence boundaries

v0.8.0 is the current release line. It keeps the public gateway surface stable,
strengthens deterministic governance, and records evidence limits rather than
promoting preview or owner-gated capabilities to product claims:

1. **Operations overview API** at `GET /api/overview` — a compact JSON snapshot
   behind `dashboard:read`; the gateway remains terminal-first and does not serve
   a browser console page.
2. **Governed provider and state paths** — virtual-key accounting, Responses
   ownership, local-first knowledge retrieval, MCP allow-lists, and PostgreSQL
   state modes are validated by focused tests and repository gates.
3. **Honest approximation boundaries** — the default cache similarity layer and
   deterministic embedding provider are lexical/approximate unless a governed
   external embedding operation is explicitly attached.
4. **Independent verification on-ramps** — dependency scanning, SBOM/provenance
   checks, public-clone checks, and protocol/client evidence tooling are part of
   the release gates.

The remaining local-client receipt certification, real Windows deployment,
PostgreSQL production topology, external runner authorization, real-provider
quality, and soak evidence are explicitly evidence or owner gates. They must not
be represented as complete by local fake-provider tests.

## Repository Focus Boundaries

The public product is the gateway stack: `apps/ai-gateway-service`,
`apps/agent-console`, `packages/mcp-server`, `packages/mcp-service`, and the
`packages/shared-*` foundation.

The following packages are **labs**: `forge-core`, `taiji-beidou-engine`,
`workforce-scheduler`, `workforce-contracts`, `position-library`,
`employee-brain-adapter`, `web-agent`, `codex-context-gateway`,
`context-codec-core`, `im-connector-feishu`, and `im-connector-wecom`.
Labs packages are experimental owner-vision subsystems. They stay
compile-clean and tested, but they are not product claims, do not appear in
the public architecture narrative, and are excluded from release notes.
If a labs package still has no gateway-runtime import by v0.8.0, moving it
out of this repository is the default decision (owner call, separate PR,
per the subtraction ledger discipline).

IM connector packages remain explicit workspace dependencies because the
current gateway runtime imports them. Remove or split them only through a
separate ownership decision that updates the runtime imports, workspace graph,
and release evidence together.

## Not Doing

Explicit non-goals, recorded so they are re-decided deliberately instead of
drifting in:

- A browser console or dashboard page. The public-clone gate pins `GET /ui`
  and `GET /console` to 404; serving a browser page would require an explicit
  owner revision of that terminal-first invariant, not a drift-in feature.
- A browser chat UI. CLI, API, and MCP remain the interaction surfaces.
- A token resale/billing platform (payment gateways, top-ups, resale
  pricing). Spend reporting stays an internal cost-evidence feature.
- Built-in high-availability orchestration (quorum election, external HA
  control). The repository ships drills and PostgreSQL state modes, and
  states their limits honestly.
- Real provider calls by default, or silent provider behavior of any kind.
- Production-readiness, L5-autonomy, or AGI claims without independent,
  reproducible evidence.

## Next: A Dependable Developer Platform

- Maintain and version the public HTTP and SDK contracts
- Expand the MCP contract only when durable approval/idempotency evidence exists
- Continue CLI and TUI coverage for agents, knowledge, routing, and approvals
- Keep provider adapters bounded by the governed operation lifecycle
- Publish focused examples for routing, agents, RAG, approvals, and evaluation
- Extend durable workflow recovery only with cross-process evidence
- Expand deployment guidance, telemetry, and operational diagnostics
- Establish repeatable external evaluation packages and independent review

## Then: Governed Agent Collaboration

- Interoperable contracts for specialized agents and tools
- Policy-aware planning, delegation, and task handoff
- Durable memory with explicit ownership and retention controls
- Budget, permission, approval, evidence, and rollback across long-running work
- Sandboxed execution and stronger isolation boundaries
- Portable evaluation suites for safety, quality, cost, and reliability

## Long-Term Direction

The long-term ambition is an open foundation for increasingly general,
cooperative, and dependable machine intelligence while preserving human
authority.

That ambition is not a current capability claim. Production readiness, L5
autonomy, and AGI require independent, reproducible evidence that is broader
than local tests or repository checks.

## Help Shape It

- Discuss architecture and priorities in
  [GitHub Discussions](https://github.com/happy520ai/unified-ai-system/discussions).
- Pick a scoped contribution from
  [Issues](https://github.com/happy520ai/unified-ai-system/issues).
- Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
