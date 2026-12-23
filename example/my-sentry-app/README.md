# Sentry Middleware Example App

This is a runnable Prisma 8 application used to test and verify the `prisma-orm-extension-sentry` package locally.

It demonstrates the middleware capturing the Prisma 8 activity tree and mapping it to Sentry spans (`transaction` → `orm-call` → `statement`).

## Prerequisites

- **Node.js**: `v22.18.0` or newer (required by Prisma 8)
- **Database**: A PostgreSQL >= 15 database (e.g. [Prisma Postgres](https://www.prisma.io/postgres))
- **Sentry**: A Sentry account and project DSN

## Setup

1. **Build the root package and install dependencies:**

   ```bash
   npm run build --prefix ../..
   npm install
   ```

2. **Configure environment variables:**

   Copy `.env.example` to `.env` and fill in your credentials:

   ```bash
   cp .env.example .env
   ```

   ```env
   DATABASE_URL="postgresql://..."
   SENTRY_DSN="https://...@o....ingest.sentry.io/..."
   ```

3. **Initialize the database:**

   ```bash
   npx prisma db init
   ```

4. **Run the example or end-to-end verification script:**

   ```bash
   npm start
   npm run test:e2e
   ```
