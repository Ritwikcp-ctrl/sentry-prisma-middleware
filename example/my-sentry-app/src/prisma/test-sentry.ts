import 'dotenv/config';
import * as Sentry from '@sentry/node';
import { db } from './db.ts';

async function main() {
  console.log('Test 1: successful transaction');

  await db.transaction(async (tx) => {
    await tx.orm.public.User.first();
    await tx.orm.public.User.create({
      email: `e2e-${Date.now()}@example.com`,
    });
  });

  console.log('Test 1 complete');

  console.log('Test 2: failing query');

  try {
    const dupEmail = `dup-${Date.now()}@example.com`;
    await db.orm.public.User.create({ email: dupEmail });
    await db.orm.public.User.create({ email: dupEmail });
  } catch (e) {
    console.log('Test 2 caught at caller:', (e as Error).message);
    Sentry.captureException(e);
  }

  console.log('Test 3: rolled-back transaction');

  try {
    await db.transaction(async (tx) => {
      await tx.orm.public.User.first();
      throw new Error('deliberate rollback');
    });
  } catch (e) {
    console.log('Test 3 caught at caller:', (e as Error).message);
  }

  console.log('Flushing to Sentry...');
  const flushed = await Sentry.flush(5000);
  console.log(flushed ? 'Flushed successfully' : 'Flush timed out');

  await db.close();
}

main().catch((err) => {
  console.error('E2E failed:', err);
  process.exit(1);
});
