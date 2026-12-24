// Loaded with require() by the requireInProgress probe of the Meteor soak (copied to
// <app>/.soak/, which Meteor's build ignores). Its top level waits in a fiber, so a second
// require() from another fiber meanwhile must throw instead of returning partial exports.
const Fiber = globalThis.__soakFiber;
Fiber.await(new Promise((ok) => setTimeout(ok, 30)));
module.exports = { value: "probe-loaded" };
