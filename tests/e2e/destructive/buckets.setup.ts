import { test as setup } from '@playwright/test';
import { STORAGE_STATE, requireUserId, type Role } from './roles.util.ts';
import { ACCOUNT_STATE_TIMEOUT_MS, setAccountState } from './account-state.util.ts';
import { ensureBucketInEachRegion, readBucketList } from './buckets.util.ts';
import { isRegion } from './regions.util.ts';
import { deleteStaleUploads, readCsrfToken } from './presign.util.ts';

// Staging sometimes resets its storage layer and every bucket disappears, which
// breaks the upload tests in buckets.spec.ts. This project re-seeds one bucket
// per region for every role. It runs once per role (after `auth.setup.ts`, see
// the `destructive-seed-buckets` project in playwright.config.ts) instead of racing across
// the parallel browser projects.
//
// `unpaid` is seeded as `past_due`, which the subscription guard rejects with
// 403 GRACE_PERIOD_WRITE_BLOCKED, so creating a bucket as that role needs the
// account temporarily switched to the `paid` state. The role's own state is
// restored afterwards — before any spec runs — so the dashboard and upload
// tests still see `past_due`. `disabled` rests with a canceled subscription
// and disabled tenants, so it takes the same detour.
//
// The roles the upload tests in buckets.spec.ts run as also get their buckets
// swept of the uploads that failed runs left behind.
const SEED_PLAN: ReadonlyArray<{
  role: Role;
  needsActiveSubscription: boolean;
  uploads: boolean;
}> = [
  { role: 'paid', needsActiveSubscription: false, uploads: true },
  { role: 'trial', needsActiveSubscription: false, uploads: true },
  { role: 'unpaid', needsActiveSubscription: true, uploads: false },
  { role: 'disabled', needsActiveSubscription: true, uploads: false },
];

// The sweep stops starting new requests once its budget is spent. The timeout
// leaves room past the budget for the requests still in flight then (a presign
// within Playwright's request timeout, then a DELETE within 15 s) and for the
// bucket list. A sweep that reached the timeout would fail this setup project
// and skip every browser project that depends on it.
const STALE_UPLOAD_SWEEP_BUDGET_MS = 120_000;
const STALE_UPLOAD_SWEEP_TIMEOUT_MS = 300_000;

for (const { role, needsActiveSubscription, uploads } of SEED_PLAN) {
  setup.describe(`${role} user`, () => {
    setup.use({ storageState: STORAGE_STATE[role] });

    if (uploads) {
      setup('delete stale uploads from every bucket', async ({ page }) => {
        setup.setTimeout(STALE_UPLOAD_SWEEP_TIMEOUT_MS);
        const deadline = Date.now() + STALE_UPLOAD_SWEEP_BUDGET_MS;
        const csrfToken = await readCsrfToken(page.request);
        const buckets = await readBucketList(await page.request.get('/api/buckets'));
        let deleted = 0;
        for (const { bucketName, region } of buckets) {
          if (!isRegion(region)) continue;
          // Only warns: a region whose storage backend is down must not stop
          // the whole suite over a cleanup, and the next run sweeps again.
          try {
            const sweep = await deleteStaleUploads(page.request, csrfToken, {
              region,
              bucket: bucketName,
              deadline,
            });
            deleted += sweep.deleted;
            if (!sweep.finished) {
              console.warn(
                `Stopped sweeping stale ${role} uploads at the time budget after deleting ` +
                  `${deleted}; the next run continues.`,
              );
              return;
            }
          } catch (error) {
            console.warn(`Could not sweep stale uploads from "${bucketName}": ${String(error)}`);
          }
        }
        console.log(`Deleted ${deleted} stale ${role} uploads.`);
      });
    }

    setup('seed a bucket in every region', async ({ page }) => {
      if (!needsActiveSubscription) {
        await ensureBucketInEachRegion(page, role);
        return;
      }

      // The step changes the account state twice, so it gets twice the budget
      // of a single change.
      setup.setTimeout(2 * ACCOUNT_STATE_TIMEOUT_MS);
      const userId = requireUserId(role);
      try {
        // The Lambda writes the `paid` billing row before it syncs the tenants,
        // so a failed sync leaves the row changed and the `finally` restores it.
        await setAccountState(userId, 'paid');
        await ensureBucketInEachRegion(page, role);
      } finally {
        await setAccountState(userId, role);
      }
    });
  });
}
