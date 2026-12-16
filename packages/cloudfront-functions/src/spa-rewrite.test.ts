import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

interface QueryValue {
  value: string;
  multiValue?: { value: string }[];
}

interface CloudFrontRequest {
  method: string;
  uri: string;
  querystring?: Record<string, QueryValue>;
  headers: Record<string, { value: string }>;
}

interface CloudFrontResponse {
  statusCode: number;
  statusDescription: string;
  headers: Record<string, { value: string }>;
}

// The handler returns either the request, possibly rewritten, or a redirect
// response. Making every field of both optional lets the rewrite tests read
// `.uri` directly, and the redirect tests compare the whole object.
type HandlerResult = Partial<CloudFrontRequest> & Partial<CloudFrontResponse>;
type Handler = (event: { request: CloudFrontRequest }) => HandlerResult;

const sourceUrl = new URL('./spa-rewrite.js', import.meta.url);
const source = readFileSync(sourceUrl, 'utf8');
// The CloudFront runtime has no modules, so the file is evaluated as a script
// and `handler` is picked up off the resulting scope. Tests therefore exercise
// the deployed bytes rather than a second model of the routing logic.
const handler = runInNewContext(`${source}; handler`) as Handler;
const sstConfig = readFileSync(new URL('../../../sst.config.ts', import.meta.url), 'utf8');
const sharedConstants = readFileSync(
  new URL('../../shared/src/constants.ts', import.meta.url),
  'utf8',
);

function request(
  uri: string,
  {
    method = 'GET',
    destination = 'document',
    querystring,
    host,
  }: {
    method?: string;
    destination?: string | null;
    querystring?: Record<string, QueryValue>;
    host?: string;
  } = {},
): CloudFrontRequest {
  const headers: Record<string, { value: string }> = {};
  if (destination !== null) headers['sec-fetch-dest'] = { value: destination };
  if (host !== undefined) headers.host = { value: host };
  return { method, uri, headers, querystring };
}

// The handler runs in its own vm context, so a response it builds has that
// context's Object prototype and never strictly equals one built here. A
// structured clone of its result brings it into this context without changing
// its fields.
function runHandler(req: CloudFrontRequest): HandlerResult {
  return structuredClone(handler({ request: req }));
}

function expectedRedirect(location: string): CloudFrontResponse {
  return {
    statusCode: 308,
    statusDescription: 'Permanent Redirect',
    headers: { location: { value: location } },
  };
}

function objectPaths(root: URL): string[] {
  const dir = fileURLToPath(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${relative(dir, `${entry.parentPath}/${entry.name}`).replaceAll('\\', '/')}`);
}

describe('SPA CloudFront rewrite', () => {
  it('stays within the CloudFront Function source-size limit', () => {
    expect(Buffer.byteLength(source, 'utf8')).toBeLessThanOrEqual(10 * 1024);
  });

  it.each([
    ['root', '/'],
    ['top-level route', '/dashboard'],
    ['nested route', '/buckets/example'],
    ['trailing slash', '/buckets/example/'],
    ['encoded route segment', '/buckets/example%20bucket'],
    ['dot in a parent segment', '/release.v2/guide'],
    ['bucket name containing dots', '/buckets/my.bucket.com'],
    ['object list under a dotted bucket', '/buckets/my.bucket.com/objects'],
  ])('rewrites %s navigation to index.html', (_name, uri) => {
    expect(handler({ request: request(uri) }).uri).toBe('/index.html');
  });

  it('preserves query strings while rewriting a navigation', () => {
    const querystring = {
      tab: { value: 'billing' },
      returnTo: { value: '/buckets/example' },
    };
    const result = handler({ request: request('/settings', { querystring }) });
    expect(result.uri).toBe('/index.html');
    expect(result.querystring).toBe(querystring);
  });

  it.each([
    ['assets root', '/assets'],
    ['extensionless asset', '/assets/runtime'],
    ['extensionless static file', '/static/config'],
    ['well-known root', '/.well-known'],
    ['well-known protocol resource', '/.well-known/openid-configuration'],
    ['missing JavaScript', '/assets/missing.js'],
    ['missing CSS', '/missing.css'],
    ['missing source map', '/app.js.map'],
    ['missing image', '/missing.svg'],
    ['missing manifest', '/manifest.webmanifest'],
    ['missing HTML object', '/missing.html'],
    ['dotfile', '/.env'],
  ])('does not rewrite %s', (_name, uri) => {
    expect(handler({ request: request(uri) }).uri).toBe(uri);
  });

  // CloudFront's ordered behaviors, not this function, keep the API and auth
  // paths off the website origin. `/api/*` matches every API route including
  // /api/auth/callback; `/login` and `/logout` match exactly and are the only
  // auth paths the route manifest serves. What is left over — a bare `/api`,
  // or a `/login/...` subpath that no route claims — reaches the default
  // behavior and becomes a console route, where the client router answers.
  it.each([
    ['bare API root', '/api'],
    ['unclaimed login subpath', '/login/callback'],
    ['unclaimed logout subpath', '/logout/callback'],
  ])('rewrites %s, which no ordered behavior claims', (_name, uri) => {
    expect(handler({ request: request(uri) }).uri).toBe('/index.html');
  });

  it.each(['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'])(
    'does not rewrite %s requests',
    (method) => {
      expect(handler({ request: request('/dashboard', { method }) }).uri).toBe('/dashboard');
    },
  );

  it.each(['empty', 'script', 'style', 'image', 'font', 'iframe'])(
    'does not rewrite sec-fetch-dest=%s',
    (destination) => {
      expect(handler({ request: request('/extensionless-resource', { destination }) }).uri).toBe(
        '/extensionless-resource',
      );
    },
  );

  it('serves the shell to clients that send no Fetch Metadata', () => {
    expect(handler({ request: request('/dashboard', { destination: null }) }).uri).toBe(
      '/index.html',
    );
  });

  it('matches Fetch Metadata case-insensitively', () => {
    expect(handler({ request: request('/dashboard', { destination: 'DOCUMENT' }) }).uri).toBe(
      '/index.html',
    );
  });

  // Anything actually in the bucket has to survive the classifier, whatever a
  // build adds to it. `public/` is copied to the bucket root; `dist/` is the
  // built site and is only present after `pnpm build`.
  const publicObjects = objectPaths(new URL('../../website/public/', import.meta.url));
  const distObjects = objectPaths(new URL('../../website/dist/', import.meta.url));
  const bucketObjects = [...publicObjects, ...distObjects];

  it('has bucket objects to check', () => {
    expect(bucketObjects.length).toBeGreaterThan(0);
  });

  // Locally the build is optional. In CI a missing build would quietly shrink
  // the cases below to the files in `public/`.
  it.skipIf(!process.env.CI)('finds the website build in website/dist/ when running in CI', () => {
    expect(
      distObjects,
      'website/dist/ is missing or empty; run `pnpm build` before the cloudfront-functions tests',
    ).not.toHaveLength(0);
  });

  it.each([...new Set(bucketObjects)])('passes bucket object %s through untouched', (uri) => {
    expect(handler({ request: request(uri) }).uri).toBe(uri);
  });
});

describe('previous console host redirect', () => {
  it('redirects to the console host in constants.ts', () => {
    const canonicalHost = /PROD_CONSOLE_HOST = '([^']+)'/.exec(sharedConstants)?.[1];
    expect(source).toContain(`var CANONICAL_ORIGIN = 'https://${canonicalHost}';`);
  });

  it('redirects from one of the console alias hosts in constants.ts', () => {
    const aliasHosts = /PROD_CONSOLE_ALIAS_HOSTS = \[([^\]]*)\]/.exec(sharedConstants)?.[1] ?? '';
    const previous = /var PREVIOUS_HOST = '([^']+)';/.exec(source)?.[1];
    expect(aliasHosts).toContain(`'${previous}'`);
  });

  // The rest use the deployed hostnames from the source, so they test the same
  // bytes CloudFront runs.
  const oldHost = /var PREVIOUS_HOST = '([^']+)';/.exec(source)?.[1] ?? '';
  const canonicalOrigin = /var CANONICAL_ORIGIN = '([^']+)';/.exec(source)?.[1] ?? '';

  it.each([
    ['the root', '/'],
    ['a console route', '/dashboard'],
    ['a nested route', '/buckets/my.bucket.com/objects'],
    ['an encoded route segment', '/buckets/example%20bucket'],
  ])('redirects a navigation to %s to the same path on the console host', (_name, uri) => {
    expect(runHandler(request(uri, { host: oldHost }))).toStrictEqual(
      expectedRedirect(`${canonicalOrigin}${uri}`),
    );
  });

  // The distribution's default root object turns `/` into /index.html before
  // the function runs.
  it('redirects a navigation to /index.html to the root on the console host', () => {
    expect(runHandler(request('/index.html', { host: oldHost }))).toStrictEqual(
      expectedRedirect(`${canonicalOrigin}/`),
    );
  });

  it('redirects a navigation from a client that sends no Fetch Metadata', () => {
    expect(runHandler(request('/dashboard', { host: oldHost, destination: null }))).toStrictEqual(
      expectedRedirect(`${canonicalOrigin}/dashboard`),
    );
  });

  it('matches the host case-insensitively', () => {
    expect(runHandler(request('/dashboard', { host: oldHost.toUpperCase() }))).toStrictEqual(
      expectedRedirect(`${canonicalOrigin}/dashboard`),
    );
  });

  it.each([
    [
      'single values, as received',
      { tab: { value: 'billing' }, returnTo: { value: '%2Fbuckets%2Fa%26b' } },
      'tab=billing&returnTo=%2Fbuckets%2Fa%26b',
    ],
    [
      'a repeated key',
      { id: { value: 'one', multiValue: [{ value: 'one' }, { value: 'two' }] } },
      'id=one&id=two',
    ],
    ['a key with no value', { flag: { value: '' } }, 'flag'],
  ])('keeps a query string with %s', (_name, querystring, query) => {
    expect(runHandler(request('/settings', { host: oldHost, querystring }))).toStrictEqual(
      expectedRedirect(`${canonicalOrigin}/settings?${query}`),
    );
  });

  it('redirects a HEAD for a console page, as link checkers send', () => {
    expect(
      runHandler(request('/dashboard', { host: oldHost, method: 'HEAD', destination: null })),
    ).toStrictEqual(expectedRedirect(`${canonicalOrigin}/dashboard`));
  });

  // The handler returns the request object it was given, so each of these
  // compares against a copy taken before the call.
  it.each(['script', 'style', 'image', 'font', 'empty'])(
    'leaves a sec-fetch-dest=%s request on the previous host unchanged',
    (destination) => {
      const req = request('/dashboard', { host: oldHost, destination });
      const before = structuredClone(req);
      expect(runHandler(req)).toStrictEqual(before);
    },
  );

  it.each([
    ['GET', '/assets/index-abc123.js'],
    ['GET', '/favicon.svg'],
    ['HEAD', '/assets/index-abc123.js'],
  ])(
    'passes a %s for bucket object %s through on the previous host to a client that sends no Fetch Metadata',
    (method, uri) => {
      const req = request(uri, { host: oldHost, method, destination: null });
      const before = structuredClone(req);
      expect(runHandler(req)).toStrictEqual(before);
    },
  );

  it.each(['POST', 'PUT', 'DELETE', 'OPTIONS'])(
    'leaves a %s request on the previous host unchanged',
    (method) => {
      const req = request('/dashboard', { host: oldHost, method });
      const before = structuredClone(req);
      expect(runHandler(req)).toStrictEqual(before);
    },
  );

  it('leaves a HEAD request on any other host unchanged', () => {
    const req = request('/dashboard', { host: 'any-other-host.example', method: 'HEAD' });
    const before = structuredClone(req);
    expect(runHandler(req)).toStrictEqual(before);
  });

  it.each([
    ['the console host', new URL(canonicalOrigin).host],
    ['another alias', 'any-other-alias.example'],
  ])('rewrites rather than redirects a navigation on %s', (_name, host) => {
    expect(handler({ request: request('/dashboard', { host }) }).uri).toBe('/index.html');
  });
});

describe('SST CloudFront wiring', () => {
  it('does not configure distribution-wide custom error responses', () => {
    expect(sstConfig).not.toContain('customErrorResponses');
  });

  it('deploys this file as the function source', () => {
    expect(sstConfig).toContain('packages/cloudfront-functions/src/spa-rewrite.js');
    expect(sstConfig).toContain('runtime: ');
    expect(sstConfig).toContain('cloudfront-js-2.0');
    // The classifier no longer travels through @filone/shared.
    expect(sstConfig).not.toContain('SPA_REWRITE_FUNCTION_CODE');
  });

  it('associates the rewrite only with the default website behavior', () => {
    expect(sstConfig).toContain('defaultBehavior.functionAssociations = [');
    expect(sstConfig).toContain("eventType: 'viewer-request'");
    expect(sstConfig).toContain('functionArn: spaRewriteFunction.arn');
    // The transform assigns the default behavior's associations outright, so a
    // second viewer-request function added through the route's
    // `edge.viewerRequest` option would be dropped without warning.
    expect(sstConfig).not.toContain('edge.viewerRequest');
  });

  it('retains ordered API and auth behaviors outside the website default', () => {
    expect(sstConfig).toContain("'/api/*': {");
    expect(sstConfig).toContain("'/login': {");
    expect(sstConfig).toContain("'/logout': {");
  });
});
