// Deployed as a CloudFront Function on the website distribution's default cache
// behavior (viewer request). The CloudFront JavaScript 2.0 runtime is not
// Node: there are no modules, so this file has no import or export, declares
// with `var`, and exposes a top-level `handler`. sst.config.ts reads it
// verbatim at synth time and src/spa-rewrite.test.ts evaluates this same file,
// so the tested code is the deployed code.
//
// Division of labour with CloudFront's ordered cache behaviors: `/api/*`,
// `/login`, and `/logout` are ordered behaviors on the API origin, so those
// requests never reach this function and need no guard here. Everything else
// falls to the `/*` default behavior on the website bucket, which is what this
// function classifies. `/` is handled twice over: the distribution's
// defaultRootObject already maps it to /index.html before the function runs,
// and the rewrite below would produce the same URI.
//
// The same function moves navigations off the console's previous canonical
// host: a page load there is redirected to the same path and query on the
// canonical host. Nothing else is: the API keeps answering on the ordered
// behaviors above, so scripts that call the old host with an API key keep
// working (most HTTP clients drop the Authorization header when a redirect
// changes host), and a tab still open on the old host keeps loading its
// assets. src/spa-rewrite.test.ts checks both hostnames against
// packages/shared/src/constants.ts, since this file cannot import them.

var PREVIOUS_HOST = 'app.fil.one';
var CANONICAL_ORIGIN = 'https://app.filone.com';

// CloudFront hands the query string over parsed. It is rebuilt as received,
// without re-encoding, repeated keys included.
function queryString(querystring) {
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

function redirectToCanonical(uri, querystring) {
  // The default root object may already have turned `/` into /index.html.
  var path = uri === '/index.html' ? '/' : uri;
  var query = queryString(querystring || {});
  return {
    statusCode: 308,
    statusDescription: 'Permanent Redirect',
    headers: { location: { value: CANONICAL_ORIGIN + path + (query ? '?' + query : '') } },
  };
}

function handler(event) {
  var request = event.request;
  var uri = request.uri || '/';

  // A navigation is a GET. Never turn a POST, HEAD, or OPTIONS into a
  // successful HTML document.
  if (request.method !== 'GET') {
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
  if (host === PREVIOUS_HOST && isNavigation) {
    return redirectToCanonical(uri, request.querystring);
  }

  // Asset namespaces hold real objects, including extensionless ones, and
  // /.well-known holds protocol endpoints. None of them are client routes.
  if (
    uri === '/assets' ||
    uri.indexOf('/assets/') === 0 ||
    uri === '/static' ||
    uri.indexOf('/static/') === 0 ||
    uri === '/.well-known' ||
    uri.indexOf('/.well-known/') === 0
  ) {
    return request;
  }

  // Every object in the website bucket sits either at the bucket root or under
  // the asset namespaces excluded above, so a suffixed top-level path is a
  // concrete object and S3 should answer for it. A dot deeper in the path
  // belongs to a route parameter: S3 accepts bucket names such as
  // my.bucket.com, and /buckets/my.bucket.com has to stay a console deep link.
  var segments = uri.split('/');
  if (segments.length === 2 && segments[1].indexOf('.') !== -1) {
    return request;
  }

  // Past the asset checks, Fetch Metadata is the whole classifier. Clients
  // with no Fetch Metadata still get the shell, which is what makes a deep link
  // shareable.
  if (!isNavigation) {
    return request;
  }

  // Only the URI changes, so the query string survives, and this runs before
  // the cache key is computed, so a navigation and an XHR to the same path
  // cannot share a cache entry.
  request.uri = '/index.html';
  return request;
}
