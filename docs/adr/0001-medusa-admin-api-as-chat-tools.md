# Medusa's Admin API as chat tools, and nothing more

This package turns Medusa's core Admin API into chat tools, for any Medusa v2 shop. Its tools are generated from Medusa's published OpenAPI file, and one is written by hand only when Medusa needs several requests for one action, with one line in the code that says why. We chose this so that Medusa stays the one place that decides what is allowed, the package stays small, and it fits every shop instead of one.

Not here: one shop's rules, a carrier, a payment provider, a plugin, or logic Medusa does not have. They go in the shop's own `EXTENSION` file.

## Considered Options

- **Tools written by hand for one shop's needs.** We did this first for the owner's tools, and dropped it. They compared the order number, amounts and titles with what the person was shown, and repeated checks that Medusa mostly makes by itself: much code to keep for every shop.
- **Tools to send an order and change delivery prices.** Turned down: they depend on each shop's carrier. Its integration and Medusa's admin do them.

## Consequences

- When Medusa's file forgets a field that Medusa takes, the list of operations names it under `missing`.
- The question a chat client asks shows the request's own fields, such as the ID of a payment. The tool's description tells the assistant to say in plain words what will happen.
- A tool that goes further may enter later as experimental: off by default, switched on by a setting, and marked as such in the README.
