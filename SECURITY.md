# Security

Please report security problems privately, not in a public issue. Use GitHub's "Report a vulnerability" button on the Security tab of this repository.

Include what you found, how to reproduce it, and what it could expose. Particular areas of interest: cross-workspace data access (row-level security), the public chat endpoints and widget, API key handling, DKIM key storage, and the crawler reaching private networks.

If you run this software, set `NODE_ENV=production`, use long random `ADMIN_KEY` and `SECRET_KEY` values, serve it over HTTPS, and keep the database role `agent_app` restricted.
