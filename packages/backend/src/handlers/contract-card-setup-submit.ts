// POST half of the public card-setup route.
//
// The route manifest names each handler once, so this file is the POST
// route. It runs the same function as the GET confirm page: a POST creates
// the Checkout session, and a GET only shows the page.

export { handler } from './contract-card-setup.ts';
