# agent-wiki design

The end-state design of agent-wiki, one section per file. Read [00-overview.md](00-overview.md) first.

Section and subsection numbers are fixed: `docs/DECISIONS.md`, `docs/errors.md`, the contract files and code comments cite them as "§7.4". A removed subsection keeps its number empty; numbers are never shifted.

The design describes more than v0.1. For v0.1, the contract files win once they exist: `api/openapi.yaml`, `packages/server/migrations/0001_init.sql`, `docs/errors.md`, `packages/core/src/permissions.ts`. Choices still to confirm are in [`docs/DECISIONS.md`](../DECISIONS.md); where it and a section disagree, a **decided** entry in DECISIONS wins.

## Sections

- [Overview: conclusions](00-overview.md)
- [1. What agent-wiki is](01-what.md)
- [2. Why build it](02-why.md)
- [3. Compared with what exists](03-landscape.md)
- [4. Architecture](04-architecture.md)
- [5. Concepts and naming](05-concepts.md)
- [6. Data model](06-data-model.md)
- [7. Publishing](07-publish-path.md)
- [8. Reading and the reader](08-read-path.md)
- [9. HTTP API v1](09-api-v1.md)
- [10. The `awiki` CLI](10-cli.md)
- [11. Comments and the agent loop](11-comments-and-handoff.md)
- [12. Identity and permissions](12-permissions.md)
- [13. Renditions, search and knowledge bases](13-search-and-kb.md)
- [14. Assets, slides, apps, PDF](14-rich-pages.md)
- [15. Events, notifications and integrations](15-events-and-integrations.md)
- [16. Security](16-security.md)
- [17. Agent integration](17-agent-integration.md)
- [18. Operations](18-operations.md)
- [19. Testing](19-testing.md)
- [20. Roadmap](20-roadmap.md)
- [21. v0.1: Publish](21-v0.1.md)
- [22. Risks](22-risks.md)
- [23. Open questions](23-open-questions.md)

Related: [`docs/DECISIONS.md`](../DECISIONS.md) · [`docs/errors.md`](../errors.md) · [`docs/acceptance.md`](../acceptance.md)

## Conventions

- Examples use made-up people and spaces (`alice`, `bob`, `team`, `wiki.example.com`).
- "Initial value" marks numbers we expect to tune; "proposed" marks choices pending in DECISIONS.
- Diagrams are Mermaid, rendered by GitHub.
- Writing changes to the design: change the section and, if it alters a decision, the DECISIONS entry, in the same PR. Behaviour that ships differently from the design updates the design in the same PR (AGENTS.md).
