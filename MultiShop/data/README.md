# Storefront data placeholders

`business-settings.json` is the single source for public, non-secret brand and business settings. Replace `null`, empty arrays and `ownerInputRequired` placeholders only with owner-confirmed facts. Payment credentials, database URLs, private keys and customer/order data must never be added to this public directory.

`categories.json` contains the seven approved initial categories. Category counts are calculated from published product records; the website does not store invented totals. The category images are intentionally unset until approved crochet photography is supplied.

`products.json` is intentionally empty. Add only genuine, owner-approved product records. A published product needs a real name, slug, category, availability/ordering details and the appropriate verified price or quote-only status. Do not add template products, fake prices, ratings, sales, stock or discounts.

These JSON files are the static fallback for public catalogue and business settings. The browser runtime is configured for the owner-created Supabase project through `runtime-config.json`; the backend loader uses Supabase when its public configuration and service are available. Editing these JSON files changes fallback data only and does not update Supabase. The repository includes an administration interface, but cart-to-order processing, checkout, payments, newsletter delivery and contact-message delivery are not thereby made operational. The current project's migration history contains the repository migration names, but that is not a schema-compatibility test; inspect the live schema and policies before relying on a workflow or replaying migrations.
