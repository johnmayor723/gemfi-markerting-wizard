# Contributing

Thanks for helping. This project sends email and posts to social platforms for real businesses, so changes are reviewed with extra care.

## Set up

Node 22+, PostgreSQL 14+ and Redis are needed. Copy `.env.example` to `.env`, then:

```bash
npm install
npm run migrate
npm test
```

Tests run against a real database and Redis. Use throwaway ones, never production.

## Rules for pull requests

- Add or update tests. `npm test` must pass.
- Every new route needs an entry in `src/docs/routes.js`. A test fails otherwise.
- Every table that holds client data needs row-level security. Never read or write tenant data outside `withWorkspace()`.
- Nothing may be sent or posted without a person's approval. Do not weaken the draft checks in `src/drafts/validate.js`.
- Visitor and website text is untrusted. Render it with `textContent`, and pass it to models as data, not instructions.
- Schema changes are new numbered files in `migrations/`. Do not edit an applied migration.
- Never commit secrets, real client data or real email addresses.
- Keep pull requests small and describe what you tested.

## Reporting problems

Bugs and ideas: open an issue. Security problems: see [SECURITY.md](SECURITY.md).
