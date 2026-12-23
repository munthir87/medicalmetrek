# ProfClinic IT Helpdesk — Vercel + Supabase + GitHub

This repository-ready edition uses Vercel native Express detection to run the existing Express helpdesk as a Vercel Function and uses Supabase-hosted PostgreSQL for tickets, email verification codes, audit history, and persistent sessions. It keeps the employee flow (email OTP on `@profclinic.sa`), ticket history, and IT dashboard.

## Important Saudi data-location decision

**Do not put real employee or ticket data into this stack until ProfClinic's privacy/security owner approves the cross-border processing and vendor terms.** The current published Supabase region list includes Mumbai (`ap-south-1`) and Singapore (`ap-southeast-1`) but no Saudi region. Vercel's published function regions likewise have no Saudi region. This configuration selects Mumbai (`bom1`) for Vercel Functions and Mumbai (`ap-south-1`) for Supabase to keep compute close to the database; it does **not** provide Saudi data residency. Vercel also documents that some processing may occur in other countries. If Saudi-only residency is mandatory, use Saudi-hosted application and database infrastructure instead of this Vercel/Supabase design.

## 1. Create the Supabase project

1. Create a Supabase project in **South Asia (Mumbai / `ap-south-1`)** after approval.
2. Save the database password in your company password manager.
3. Open **Project Settings → Database → Connection string → Session pooler**. Copy the URI and replace the placeholder password. Use the session pooler on port `5432`; do not use the transaction pooler for this `pg` + `connect-pg-simple` app. Run the migration as the project owner, then configure the app connection string with the restricted runtime role described below.
4. In Supabase **SQL Editor**, run the full contents of `migrations/001_init.sql`.
5. Confirm the tables `tickets`, `email_verifications`, `audit_log`, `user_sessions`, and `api_rate_limits` exist. The migration revokes table access from Supabase `anon` and `authenticated` API roles; the app connects only from its server-side Vercel Function.
6. For production, create a dedicated least-privilege PostgreSQL login for the app and grant it only `CONNECT` on the database, `USAGE` on `public`, and `SELECT, INSERT, UPDATE, DELETE` on these five tables plus `USAGE, SELECT` on their sequences. Use that login in `DATABASE_URL`; do not use the database owner credential as the permanent app credential.

The app uses server-side PostgreSQL access only. Do not put the database password, service-role key, or any secret in a `NEXT_PUBLIC_` variable or browser code. This project does not require the Supabase browser SDK or a public anon key.

## 2. Push this folder to GitHub

Create a **private** repository, for example `profclinic-it-helpdesk`, then from this folder run:

```bash
git init
git add .
git commit -m "Prepare ProfClinic helpdesk for Vercel and Supabase"
git branch -M main
git remote add origin https://github.com/YOUR-ORG/profclinic-it-helpdesk.git
git push -u origin main
```

The included GitHub Actions workflow runs Node syntax checks on pushes and pull requests. Protect `main` and require the workflow to pass before merging.

## 3. Import into Vercel

1. In Vercel, choose **Add New → Project → Import Git Repository** and select the private GitHub repository.
2. Framework preset: **Other**. Root directory: repository root. Build command can be left blank; install command `npm install` (or leave automatic). Node.js runtime: 22.
3. In **Project Settings → Functions**, verify the region is Mumbai (`bom1`); `vercel.json` also pins it. Vercel detects the exported Express app in `src/server.js`; no custom API wrapper is needed. Vercel serves assets in `public/` through its CDN.
4. Add the environment variables below in Vercel **Settings → Environment Variables** for Production and Preview as appropriate. Use separate Supabase projects and credentials for Preview if preview deployments are enabled.
5. Deploy. Every push to `main` will create a production deployment; pull requests create preview deployments when enabled.

## 4. Vercel environment variables

Copy the variable names from `.env.vercel.example` into Vercel. Required values:

- `DATABASE_URL`: Supabase **session pooler** URI.
- `DATABASE_SSL`: `true`.
- `PG_POOL_MAX`: `2`.
- `NODE_ENV`: `production`.
- `SESSION_SECRET`: at least 32 random characters; generate with `openssl rand -base64 48`.
- `ALLOWED_EMAIL_DOMAINS`: `profclinic.sa`.
- `APP_BASE_URL`: `https://helpdesk.profclinic.sa` after domain setup (use the Vercel deployment URL temporarily before then).
- `OTP_TTL_MINUTES`: `10`.
- `OTP_MAX_ATTEMPTS`: `5`.
- `MAIL_PROVIDER`: `graph`.
- `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID`, `GRAPH_CLIENT_SECRET`, `GRAPH_SENDER`: Microsoft Entra app details and approved sender mailbox.
- `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`: strong unique admin credentials.

Generate an admin password hash locally (never paste the password into GitHub or this chat):

```bash
node -e "const c=require('crypto');const p=process.argv[1];const s=c.randomBytes(16).toString('hex');console.log(s+'$'+c.scryptSync(p,s,64).toString('hex'))" 'CHOOSE-A-LONG-UNIQUE-PASSWORD'
```

Store the output as `ADMIN_PASSWORD_HASH`. Delete the terminal history entry if your shell records command arguments; preferably use a local password prompt script instead.

## 5. Microsoft 365 email

Use the Microsoft Graph app-only mail configuration already supported by the app. In Microsoft Entra ID, register a single-tenant application, grant Microsoft Graph **Application** permission `Mail.Send`, and grant tenant admin consent. Restrict the app to the approved helpdesk sender mailbox using Exchange Application RBAC. Store the client secret only in Vercel environment variables; rotate it on a defined schedule. The sender should be a provisioned mailbox such as `helpdesk@profclinic.sa`.

## 6. Domain

In Vercel **Project → Settings → Domains**, add `helpdesk.profclinic.sa` and follow the exact DNS records Vercel displays. Do not guess the target record. After DNS verifies and HTTPS is active, set `APP_BASE_URL=https://helpdesk.profclinic.sa` and redeploy.

## 7. Test before launch

- `/healthz` returns `{"status":"ok"}`.
- A real `@profclinic.sa` mailbox receives a one-time code and can submit a ticket.
- The employee can see only tickets for the verified email session.
- IT staff can sign in, update ticket status and assign a technician.
- A non-approved email domain is rejected.
- Sessions survive separate Vercel invocations and browser refreshes.
- Verify email delivery, expired/incorrect OTP handling, rate limits, CSRF protection, logout, backups, and restore.
- Load-test realistic concurrency for approximately 500 employees.

## Production security gate

This is a deployable starter, not a security-certified enterprise service. Before real employee use, replace or protect the local admin username/password login with Microsoft Entra ID SSO + MFA and IT security group authorization; validate that the OTP/session flow meets company policy; implement shared/distributed rate limiting (the current Express rate limiter is per function instance); add monitoring and alerting; test backup restoration; perform vulnerability scanning and penetration testing; and approve retention, privacy, incident-response, and vendor/data-transfer terms. Keep all secrets out of Git. Never commit `.env` files.

## Local run

```bash
cp .env.vercel.example .env
# Fill in local test values, then:
npm install
npm run check
npm start
```

Use test data only. For production, use Vercel environment variables rather than uploading `.env` to the repository.
