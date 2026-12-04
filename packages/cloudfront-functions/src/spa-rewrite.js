// Deployed as a CloudFront Function on the website distribution's default cache
// behavior (viewer request). The CloudFront JavaScript 2.0 runtime is not
// Node: there are no modules, so this file has no import or export, declares
// with `var`, and exposes a top-level `handler`. sst.config.ts reads it
// verbatim at synth time and src/spa-rewrite.test.ts evaluates this same file,
// so the tested code is the deployed code.
//
// Division of labour with CloudFront's ordered cache behaviors: `/api/*`,
// `/login`, `/logout` and `/.well-known/oauth-protected-resource/*` are
// ordered behaviors on the API origin, so those requests never reach this
// function and need no guard here. Everything else
// falls to the `/*` default behavior on the website bucket, which is what this
// function classifies. `/` is handled twice over: the distribution's
// defaultRootObject already maps it to /index.html before the function runs,
// and the rewrite below would produce the same URI.
//
// The same function moves page loads off the console's previous canonical
// host: a GET or HEAD for a console page there is redirected to the same path
// and query on the canonical host. Nothing else is: the API keeps answering on
// the ordered behaviors above, so scripts that call the old host with an API
// key keep working (most HTTP clients drop the Authorization header when a
// redirect changes host), and asset and bucket-object requests are served as
// before, so a tab still open on the old host keeps loading its assets.
// src/spa-rewrite.test.ts checks both hostnames against
// packages/shared/src/constants.ts, since this file cannot import them.

var PREVIOUS_HOST = 'app.fil.one';
var CANONICAL_ORIGIN = 'https://app.filone.com';

// CloudFront hands the query string over parsed. It is rebuilt without
// re-encoding, repeated keys included. The parsed form loses some detail: a
// key with an empty value comes out bare, and repeats of one key come out
// together.
function formatQueryString(querystring) {
  var parts = [];
  for (var key in querystring) {
    var entry = querystring[key];
    var values = entry.multiValue ? entry.multiValue : [entry];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
    }
  }
  return parts.join('&');
}

function redirectToCanonical(path, querystring) {
  var query = formatQueryString(querystring || {});
  return {
    statusCode: 308,
    statusDescription: 'Permanent Redirect',
    headers: { location: { value: CANONICAL_ORIGIN + path + (query ? '?' + query : '') } },
  };
}

// Every object in the website bucket sits either at the bucket root or under
// an asset namespace, so these paths are S3's to answer, never client routes.
// /.well-known holds protocol endpoints. A dot deeper in the path belongs to a
// route parameter: S3 accepts bucket names such as my.bucket.com, and
// /buckets/my.bucket.com has to stay a console deep link.
function isBucketObjectPath(uri) {
  if (
    uri === '/assets' ||
    uri.indexOf('/assets/') === 0 ||
    uri === '/static' ||
    uri.indexOf('/static/') === 0 ||
    uri === '/.well-known' ||
    uri.indexOf('/.well-known/') === 0
  ) {
    return true;
  }
  var segments = uri.split('/');
  return segments.length === 2 && segments[1].indexOf('.') !== -1;
}

function handler(event) {
  var request = event.request;
  var uri = request.uri || '/';

  // A navigation is a GET; HEAD is let through only so the previous host can
  // redirect it. Never turn a POST, HEAD, or OPTIONS into a successful HTML
  // document.
  var method = request.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return request;
  }

  // Fetch Metadata tells a navigation from everything else. A browser sets
  // Sec-Fetch-Dest on every request, so `document` means a top-level
  // navigation and anything else is a subresource or an XHR. Clients that send
  // no Fetch Metadata at all (crawlers, link unfurlers, curl, the Playwright
  // request context) are treated as navigations.
  var headers = request.headers || {};
  var destination = headers['sec-fetch-dest'] ? headers['sec-fetch-dest'].value.toLowerCase() : '';
  var isNavigation = destination === '' || destination === 'document';
  var host = headers.host ? headers.host.value.toLowerCase() : '';
  var redirectsHere = host === PREVIOUS_HOST && isNavigation;

  // The default root object may already have turned `/` into /index.html,
  // which would otherwise pass as a bucket object.
  if (redirectsHere && uri === '/index.html') {
    return redirectToCanonical('/', request.querystring);
  }

  // Bucket objects pass through on every host, including the previous one, so
  // a client that sends no Fetch Metadata still gets its assets there.
  if (isBucketObjectPath(uri)) {
    return request;
  }

  // Past the bucket checks, Fetch Metadata decides what is a navigation. On
  // other hosts a client with no Fetch Metadata gets the shell, which is what
  // makes a deep link shareable.
  if (!isNavigation) {
    return request;
  }

  if (redirectsHere) {
    return redirectToCanonical(uri, request.querystring);
  }

  if (method !== 'GET') {
    return request;
  }

  // Only the URI changes, so the query string survives, and this runs before
  // the cache key is computed, so a navigation and an XHR to the same path
  // cannot share a cache entry.
  request.uri = '/index.html';
  return request;
}
