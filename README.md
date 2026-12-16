# SMZ Identity and single-school directory

Magic-link login now coexists with Google; see [setup and validation](docs/MAGIC-LINK.md). The existing hosted deployment is staging; Actions still deploy through the historical GitHub `production` environment, which holds the live secrets, until they are migrated to the prepared `staging` environment. `NODE_ENV=production` still enforces hosted security settings.

A first-party identity service for one school, with Node development entrypoints and Cloudflare deployment adapters: Pages for App A, Workers for Auth and App B, and PlanetScale Postgres through Hyperdrive.

Only Auth connects to the `smz-auth` logical database through Hyperdrive in the $5 `smzwaldorf` cluster. The cluster also contains the empty `smz-cms` logical database. App A and App B are database-free OAuth test clients. Enable `DEPLOY_DEMO_APPS=true` to publish them and register their exact production URLs through commit-triggered CI.

See [Cloudflare deployment](docs/CLOUDFLARE.md) for infrastructure configuration and the commit-triggered release workflow.

- **Identity service:** Hono + Better Auth + `@better-auth/oauth-provider`
- **Persistence:** PostgreSQL + Drizzle, split into `auth` and `directory` schemas
- **Upstream login:** Google with school email alias support, plus optional magic links for pre-approved adults
- **App A:** Vite/React public OIDC client using Authorization Code + PKCE S256
- **App B:** Hono confidential OIDC client using Authorization Code + PKCE S256 and an encrypted HttpOnly cookie session (legacy client ID `express-app`)
- **Authorization context:** live `GET /api/directory/v1/me/access-context`; roles and relationships are not embedded in ID tokens
- **School directory:** `GET /api/directory/v1/me/directory` adds scoped names, families, classes and memberships for application views. See [development school setup](docs/DEVELOPMENT-LOGIN.md#development-school-environment).

```mermaid
flowchart LR
  Google["Google OAuth"] --> Auth["Hono + Better Auth :3000"]
  Email["Resend magic link · Aida sender"] --> Auth
  Postgres[("PostgreSQL")] --> Auth
  Auth --> OIDC["OAuth 2.1 / OIDC"]
  Auth --> Directory["Directory API"]
  OIDC --> AppA["Vite App A :5173"]
  OIDC --> AppB["App B :4000"]
  Directory --> AppA
  Directory --> AppB
```

## Local setup

Requires Node.js 22+ and Docker.

```bash
cp .env.example .env
npm install
docker compose up -d
npm run db:migrate
npm run directory:seed
npm run directory:seed -- --apply
npm run dev
```

This setup is for local development and auth-flow review. the example secrets are local defaults; do
not expose these services as a production deployment.

`directory:seed` is a dry-run unless `--apply` is present. The committed file is placeholder-only. For real school data, copy it to `packages/auth-server/seeds/directory.seed.private.json`; private seed files are ignored.

Open:

- Application registrations: http://localhost:3000/admin/applications
- Directory administration (overview, users, students, families, classes): http://localhost:3000/admin ([access rules and operations](docs/ADMIN.md))
- Auth service: http://localhost:3000
- OIDC discovery: http://localhost:3000/api/auth/.well-known/openid-configuration
- App A: http://localhost:5173
- App B: http://localhost:4000
- Health: http://localhost:3000/health

## Google setup

Create a Google OAuth **Web application** client and register this exact redirect URI:

```text
http://localhost:3000/api/auth/callback/google
```

Add its client ID and secret to `.env`. Google sign-in requires a verified email, a pre-approved active adult and a valid invitation.

### School email domains

`SCHOOL_EMAIL_DOMAINS` defaults to `smzwaldorf.education,smzwaldorf.com`. The first domain completes school usernames in Admin. For example, entering `lin` saves `lin@smzwaldorf.education`. Full addresses keep their specified domain.

- Sign in to Google using the primary Workspace account. For an address on a listed domain, SMZ requires a verified email and a Google Workspace domain (`hd`) on the list. The same username on any listed domain matches one approved account.
- Email sign-in accepts a full address on any listed domain and sends the link to the stored address. Aliases share the same request limit.
- Other domains use exact normalized email matching. SMZ blocks ambiguous matches and conflicting Google links. A domain alone grants no access.

To change the primary domain, put it first and keep the old domain listed while it remains a school alias. Include only school-controlled domains where the same usernames belong to the same people. Set the variable in local `.env` or as a GitHub Actions variable for the Auth deployment, then restart or redeploy Auth. Existing login addresses, IDs and roles stay unchanged.

## Seed format and lifecycle

The schema is [directory.seed.schema.json](/Users/harryworld/Developer/smzwaldorf/smz-auth/packages/auth-server/seeds/directory.seed.schema.json); the runnable placeholder is [directory.seed.example.json](/Users/harryworld/Developer/smzwaldorf/smz-auth/packages/auth-server/seeds/directory.seed.example.json).

The seed validates all IDs and cross-references before opening a transaction. Re-applying it is idempotent. Disabling a person removes Google linkage, sessions, consents, access tokens, and refresh tokens. Revoking one app removes that person/client pair’s consents and OAuth tokens. The directory API also checks PostgreSQL on every request, so lifecycle changes block access immediately even before a JWT expires.

## Verification

```bash
npm run typecheck
npm test
npm run test:integration -w @smz/auth-server
npm run build
```

The integration suite expects the local PostgreSQL container and covers repeat seed application, live dual-role scope resolution, inactive memberships, and immediate app revocation. A real-Google smoke requires credentials and an approved email; no development bypass or demo identity is enabled.

See [Architecture](/Users/harryworld/Developer/smzwaldorf/smz-auth/docs/ARCHITECTURE.md) for ownership boundaries and the future `email-cms` contract.


## CMS registration and coordinated logout (2026-09-12)

Set production `CMS_ORIGIN=https://smz-cms.pages.dev` to enable the public `email-cms` client. Commit-triggered CI registers the exact `/auth/callback`, `/login` and `/logout/local` URLs with Authorization Code + PKCE and directory scopes. Registration makes the client available to eligible adults without importing people. CMS owns a separate uncached Hyperdrive to the `smz-cms` logical database on the existing cluster; Auth keeps its existing `smz-auth` binding.

The registered logout coordinator supports all enabled trusted clients, preserving App A/B aliases. It deletes the initiating central session's linked grants transactionally, leaves other devices' sessions intact, and verifies live session IDs on directory requests. Cleanup frames require exact registered origins and one-time state; unconfirmed cleanup is reported after 3.5 seconds. App A's deployed `/logout/local` headers permit only Auth framing. App B clears its cookie chunks and acknowledges Auth without following a caller redirect. Browser restrictions may prevent third-party local cleanup, but cannot restore central authorization.

Release validation includes PostgreSQL integration tests for CMS/App A/App B initiation, token and refresh rejection, other-device preservation, invalid returns and database failures. Production Google/browser verification remains a separate release check.

To connect a new website, open **Admin → Site access → Add application**. The setup page provides the OIDC configuration for browser or server apps. See [application setup](docs/ADMIN.md#add-an-application).

## Application access

An active adult with a matching Auth identity and valid invitation can sign in to any enabled, registered client. Staging also checks its configured accounts and roles. Each app controls what a signed-in user may do. Hiding a launcher link only changes navigation.

Directory seeds no longer need `appAccess`. The CLI accepts old lists of active grants and rejects requested revocations because they cannot restrict an individual app. Existing `directory.app_access` rows are preserved and ignored. To block a user across apps, disable the account.

## Repeatable newsletter demo

See [the two-family demo guide](docs/DEMO-NEWSLETTER.md) for insert-only synthetic seeds and the Resend inbox test. `npm run seed:demo` prints a plan; `--check` rehearses with rollback and `--apply` writes only a new fixture.

## Family and personal profile approvals

The native Auth portal at `/profiles` supports family submissions, personal profile change requests, independent admin/registrar approval, and revision history. See [setup and verification](docs/FAMILY-PROFILES.md).
