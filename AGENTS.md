# medusa-shop-mcp

Medusa's core Admin API as chat tools, for any Medusa v2 shop, generated from Medusa's OpenAPI file first. One shop's rules, a carrier, a payment provider or a plugin do not belong here: see [the decision](docs/adr/0001-medusa-admin-api-as-chat-tools.md). When a change does not fit, say so instead of making it.

This repository is public: nothing about any particular shop in the code, tests or texts.

## Tests

They run on a real, empty Medusa and need an empty Postgres database: see [Development](README.md#development) for the commands. Never run them against a live shop.

## Agent skills

### Issue tracker

Issues and specs live in this repository's GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels, each named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `docs/adr/`, and a `GLOSSARY.md` once a term needs it. See `docs/agents/domain.md`.
