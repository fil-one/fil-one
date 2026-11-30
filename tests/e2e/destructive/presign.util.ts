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
  const { url } = await presignUrl(api, csrfToken, region, { op: 'deleteObject', bucket, key });
  const response = await fetch(url, {
    method: 'DELETE',
    signal: AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(
      `DELETE of "${key}" in bucket "${bucket}" (${region}) returned ${response.status}: ` +
        (await response.text()),
    );
  }
}

// Deletes the uploads that failed runs left behind in a bucket. Only uploads
// older than STALE_UPLOAD_AGE_MS go, so a run sweeping the bucket never
// deletes an object another run's test is still using.
export async function deleteStaleUploads(
  api: APIRequestContext,
  csrfToken: string,
  { region, bucket }: { region: Region; bucket: string },
): Promise<void> {
  const cutoff = Date.now() - STALE_UPLOAD_AGE_MS;
  const uploads = await listUploads(api, csrfToken, { region, bucket });
  for (const { key, lastModified } of uploads) {
    if (lastModified < cutoff) await deleteObject(api, csrfToken, { region, bucket, key });
  }
}

async function listUploads(
  api: APIRequestContext,
  csrfToken: string,
  { region, bucket }: { region: Region; bucket: string },
): Promise<Array<{ key: string; lastModified: number }>> {
  const uploads: Array<{ key: string; lastModified: number }> = [];
  let continuationToken: string | undefined;
  do {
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
    uploads.push(...parseListedObjects(xml));
    continuationToken = readXmlElement(xml, 'NextContinuationToken');
  } while (continuationToken);
  return uploads;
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
