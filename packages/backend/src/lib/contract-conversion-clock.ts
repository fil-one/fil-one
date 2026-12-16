// The clock read immediately before subscriptions.create.
//
// The handler installs this function. deps.now stays the time the request
// started. 08:00:00.000 is still the full period. Create is refused when the
// fresh clock reads 08:00:00.001 or later.

export function readFreshClock(): Date {
  return new Date();
}
