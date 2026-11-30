import type { APIRequestContext } from '@playwright/test';
import type { Region } from './regions.util.ts';

// Every key the upload tests in buckets.spec.ts create starts with this.
export const UPLOAD_KEY_PREFIX = 'e2e-upload-';

// A sweep deletes only uploads older than this. Several runs of the suite can
// share a staging account at the same time, and an upload lives no longer than
// one test attempt (two minutes, see UPLOAD_TEST_TIMEOUT_MS in buckets.spec.ts).
// An hour leaves room for that and for clock skew between CI and the storage
// provider.
const STALE_UPLOAD_AGE_MS = 60 * 60 * 1000;

// A storage provider can accept a connection and then stall. Without a limit,
// a cleanup request would run into the Playwright timeout of the test or setup
// step around it, and the step would fail instead of warning. The presign
// requests to the console have Playwright's own request timeout.
const STORAGE_REQUEST_TIMEOUT_MS = 15_000;

// The presign API accepts at most this many operations per request.
const PRESIGN_BATCH_SIZE = 10;

// The cookie the console copies into the x-csrf-token header of every write.
const CSRF_COOKIE_NAME = 'hs_csrf_token';

export async function readCsrfToken(api: APIRequestContext): Promise<string> {
  const { cookies } = await api.storageState();
  return cookies.find((cookie) => cookie.name === CSRF_COOKIE_NAME)?.value ?? '';
}

export async function presignUrl(
  api: APIRequestContext,
  csrfToken: string,
  region: Region,
  op: Record<string, unknown>,
): Promise<{ url: string; expiresAt: string }> {
  const response = await sendPresignRequest(api, csrfToken, region, [op]);
  if (!response.ok()) {
    throw new Error(
      `POST /api/presign (${String(op.op)} in ${region}) returned ${response.status()}: ` +
        (await response.text()),
    );
  }
  const { items } = (await response.json()) as {
    items: Array<{ url: string; expiresAt: string }>;
  };
  return items[0];
}

export function sendPresignRequest(
  api: APIRequestContext,
  csrfToken: string,
  region: Region,
  ops: Array<Record<string, unknown>>,
) {
  return api.post(`/api/presign?region=${region}`, {
    data: ops,
    headers: { 'x-csrf-token': csrfToken },
  });
}

// S3 reports success for deleting a key that does not exist, so callers may
// delete an object the test has already deleted through the UI.
export async function deleteObject(
  api: APIRequestContext,
  csrfToken: string,
  { region, bucket, key }: { region: Region; bucket: string; key: string },
): Promise<void> {
  await deleteObjects(api, csrfToken, { region, bucket, keys: [key] });
}

// Deletes the uploads that failed runs left behind in a bucket, until the
// deadline passes. Only uploads older than STALE_UPLOAD_AGE_MS go, so a run
// sweeping the bucket never deletes an object another run's test is still
// using. Reports whether it got through the whole bucket; the next run sweeps
// what a run left.
export async function deleteStaleUploads(
  api: APIRequestContext,
  csrfToken: string,
  { region, bucket, deadline }: { region: Region; bucket: string; deadline: number },
): Promise<{ deleted: number; finished: boolean }> {
  const cutoff = Date.now() - STALE_UPLOAD_AGE_MS;
  let deleted = 0;
  let continuationToken: string | undefined;
  do {
    if (Date.now() > deadline) return { deleted, finished: false };
    const page = await listUploadsPage(api, csrfToken, { region, bucket, continuationToken });
    const staleKeys = page.uploads
      .filter(({ lastModified }) => lastModified < cutoff)
      .map(({ key }) => key);
    for (let start = 0; start < staleKeys.length; start += PRESIGN_BATCH_SIZE) {
      if (Date.now() > deadline) return { deleted, finished: false };
      const keys = staleKeys.slice(start, start + PRESIGN_BATCH_SIZE);
      await deleteObjects(api, csrfToken, { region, bucket, keys });
      deleted += keys.length;
    }
    continuationToken = page.nextContinuationToken;
  } while (continuationToken);
  return { deleted, finished: true };
}

// Presigns the deletes in one request and sends them at once.
async function deleteObjects(
  api: APIRequestContext,
  csrfToken: string,
  { region, bucket, keys }: { region: Region; bucket: string; keys: string[] },
): Promise<void> {
  const ops = keys.map((key) => ({ op: 'deleteObject', bucket, key }));
  const response = await sendPresignRequest(api, csrfToken, region, ops);
  if (!response.ok()) {
    throw new Error(
      `POST /api/presign (${keys.length} deletes in ${region}) returned ${response.status()}: ` +
        (await response.text()),
    );
  }
  const { items } = (await response.json()) as { items: Array<{ url: string }> };

  const results = await Promise.allSettled(
    items.map(async ({ url }, index) => {
      const deleted = await fetch(url, {
        method: 'DELETE',
        signal: AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
      });
      if (!deleted.ok) {
        throw new Error(
          `DELETE of "${keys[index]}" returned ${deleted.status}: ${await deleted.text()}`,
        );
      }
    }),
  );
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [String(result.reason)] : [],
  );
  if (failures.length > 0) {
    throw new Error(`Deleting from bucket "${bucket}" (${region}) failed: ${failures.join('; ')}`);
  }
}

async function listUploadsPage(
  api: APIRequestContext,
  csrfToken: string,
  {
    region,
    bucket,
    continuationToken,
  }: { region: Region; bucket: string; continuationToken: string | undefined },
): Promise<{
  uploads: Array<{ key: string; lastModified: number }>;
  nextContinuationToken: string | undefined;
}> {
  const { url } = await presignUrl(api, csrfToken, region, {
    op: 'listObjects',
    bucket,
    prefix: UPLOAD_KEY_PREFIX,
    ...(continuationToken && { continuationToken }),
  });
  const response = await fetch(url, {
    signal: AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
  });
  const xml = await response.text();
  if (!response.ok) {
    throw new Error(`Listing bucket "${bucket}" (${region}) returned ${response.status}: ${xml}`);
  }
  return {
    uploads: parseListedObjects(xml),
    nextContinuationToken: readXmlElement(xml, 'NextContinuationToken'),
  };
}

// A ListObjectsV2 response, read with regular expressions because Node has no
// XML parser. The keys are ours: the prefix and a UUID, nothing XML escapes.
function parseListedObjects(xml: string): Array<{ key: string; lastModified: number }> {
  return [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, contents]) => {
    const key = readXmlElement(contents, 'Key');
    const lastModified = Date.parse(readXmlElement(contents, 'LastModified') ?? '');
    if (!key?.startsWith(UPLOAD_KEY_PREFIX) || Number.isNaN(lastModified)) {
      throw new Error(`Cannot read an uploaded object from this listing entry: ${contents}`);
    }
    return { key, lastModified };
  });
}

function readXmlElement(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
}
