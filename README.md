# ELITE RECON — standalone

The recon board on its own website (Cloudflare), with its own logins. It runs the same board file as the Claude version (`board/elite.html`).

## How it works

| Part | Cloudflare piece |
|---|---|
| Website + server | Worker `elite-recon` |
| Cars, tasks, history, users | D1 database `elite-recon` |
| Photos and sheets | R2 bucket `elite-recon-photos` |
| Live sync between phones | Durable Object `Hub` |
| AI (VIN, sheets, updates) | Anthropic API, key kept as a Cloudflare secret |

## First deploy (Cloudflare dashboard)

1. Put this folder in a **private** GitHub repo.
2. Cloudflare → Workers & Pages → Create → **Import a repository** → pick the repo. Leave the build settings as they are, then deploy. The database, photo bucket and live-sync hub are created on the first deploy.
3. Worker → Settings → Variables and Secrets → add two **Secrets**:
   - `ANTHROPIC_API_KEY`: your key from console.anthropic.com (needs billing credit).
   - `SETUP_CODE`: any long phrase you make up, used once to create the admin.
4. Open the site, create the admin account with the setup code, then add the team in **Settings → Team**.

Optional: Worker → Settings → Domains & Routes → add your own domain.

## Updating the board

Copy the newest Claude board file over `board/elite.html` and push. Cloudflare rebuilds on every push.

## Moving the data over

After the admin account exists: `node scripts/import.mjs https://<site> <admin email> <admin password> export`. It copies cars, history, tasks, settings and photos, and links the admin to their old-board history.

## Local test

`.dev.vars` with `SETUP_CODE=...` and `AI_MOCK=1`, then `npx wrangler dev`.
