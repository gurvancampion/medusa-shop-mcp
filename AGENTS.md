# For whoever changes this package

**Purpose:** Medusa's core Admin API as chat tools, for any Medusa v2 shop.

- **Generated first.** A tool is a line in `operations` (`src/medusa.mjs`), made from Medusa's OpenAPI file. After a change there, run `node scripts/openapi.mjs 2.25.2`.
- **Written by hand** only when Medusa needs several requests for one action. One line above the tool says why.
- **No check of our own** for what Medusa refuses by itself. No new dependency.
- **Money moves once.** A call whose answer is lost or cannot be read is never sent again by itself, nor called a success.

**Not here:** one shop's rules, a carrier, a payment provider, a plugin, or logic Medusa does not have. They go in the shop's own `EXTENSION` file. This repository is public: nothing about any particular shop in the code, tests or texts.

**Later, perhaps:** a tool that goes further may enter as experimental: off by default, switched on by a setting, and marked as such in the README.

When a change does not fit, say so instead of making it.
