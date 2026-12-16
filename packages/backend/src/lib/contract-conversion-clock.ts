// The clock read immediately before subscriptions.create.
//
// The handler installs this function. deps.now stays the time the request
// started, so a preview that was valid at 07:59:59.999 is refused when create
// is reached at 08:00.

export function readFreshClock(): Date {
  return new Date();
}
