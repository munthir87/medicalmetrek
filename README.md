# IT Helpdesk Ticketing — ProfClinic

Employee IT support portal for `@profclinic.sa`: work-email verification, ticket submission, employee ticket history, and IT ticket management.

## Deployment target

This repository is configured for **Vercel Functions + Supabase PostgreSQL + GitHub**. Follow [`PROFCLINIC-VERCEL-SUPABASE-GITHUB.md`](./PROFCLINIC-VERCEL-SUPABASE-GITHUB.md) for setup, environment variables, Microsoft 365 Graph email, DNS, and launch checks.

**Data residency warning:** the currently listed Vercel and Supabase regions do not include Saudi Arabia. The provided configuration uses Mumbai for both compute and database, which is not Saudi data residency. Obtain written approval before entering real employee information. If Saudi-only hosting is mandatory, do not deploy this version to Vercel/Supabase.

## Local commands

```bash
npm install
npm run check
cp .env.vercel.example .env
npm start
```

Apply `migrations/001_init.sql` to the Supabase database before running. Keep `.env` out of Git.

## Main features

- Employee work-email OTP verification restricted to configured company domains.
- New ticket submission from outside the company network.
- Employee ticket history.
- IT dashboard with status changes and technician assignment.
- Microsoft Graph email delivery.
- PostgreSQL-backed sessions and audit log.

## Important

This is a starter implementation, not a security-certified production system. Complete the production security gate in the deployment guide before real employee use, especially Entra SSO/MFA for IT administrators, distributed rate limiting, security testing, backup/restore drills, and load testing for the expected 500 employees.
