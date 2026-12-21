ASEL BEAUTY v52 - Cloudflare Worker with Static Assets

This package serves the original v52 index.html as a static asset through the existing Worker name `asel-beauty`.
It does not modify or include the separate `asel-api` Worker or D1 database.

Deploy from this folder using:
  npx wrangler login
  npx wrangler deploy

The deploy updates the Worker named `asel-beauty`.
