# Meteor soak test

Runs `@vlasky/fibers` inside a real Meteor app under sustained load, written the way a Meteor
1.x/2.x app moved to Meteor 3 keeps its synchronous code: methods, publications, HTTP handlers,
hooks and timers start a fiber with `Fiber.run`, and shared code calls helpers built with
`Fiber.wrap` on Meteor's async APIs. Its job is to find any way the package is not robust for
those apps.

`scripts/meteor-soak.mjs` creates a fresh app with the given Meteor release, installs the
package with `meteor npm install`, copies in this directory and starts it with `meteor run`. It
drives the app from its own process with DDP clients (Node's global `WebSocket`, no
dependencies; `scripts/meteor-soak/ddp.mjs`) and HTTP requests, and runs a small HTTP upstream
for the app's outbound `fetch()` calls.

```sh
node scripts/meteor-soak.mjs 3.6.4 --package @vlasky/fibers@0.4.0 --short   # about 8 minutes
node scripts/meteor-soak.mjs 3.6.4 --minutes 30                             # the workflow default
node scripts/meteor-soak.mjs 3.6.4 --minutes 600 --scenarios core           # by hand, no upper limit
node scripts/meteor-soak.mjs 3.6.4 --short --scenarios core --lanes crud,context,board
```

In GitHub Actions: the "Meteor smoke test" workflow with `mode: soak`, one job per release and
runner, `duration` from 1 to 330 minutes (jobs end at 6 hours). The job keeps the JSON report and
the log as an artifact. A soak asked for on `windows-latest` runs on `windows-2022`: Meteor 3.6's
accounts-password compiles argon2 on Windows with the node-gyp in Meteor's bundle, which does not
recognise the Visual Studio 2026 (18) on `windows-latest`. Options: see the header of
`scripts/meteor-soak.mjs`.

## Scenarios

They run in this order; `--scenarios` picks some.

- **core**: sustained mixed load for `--minutes` (default 30; `--short`: 3). 6 users with 2
  connections each and 2 anonymous connections, 2 operation loops per connection, a cohort of
  long-parked fibers, bursts above the 120-fiber pool and periodic drains. Every lane below runs
  at once; `--lanes` picks some.
- **reload**: development reloads under light load. Server file edits make `meteor run` rebuild
  and restart the server; every third edit is a client-only change, which must not restart the
  server and must reach clients through autoupdate. After each one, every connection must
  reconnect, log in again with its resume token, get its subscription ready with the right
  documents and run operations correctly; there must be one server process, the workers must be
  up and no `ERR_FIBER_*` (such as `ERR_FIBER_ALREADY_LOADED`) may appear.
- **shutdown**: with 10 methods parked for 2 minutes and a change-stream publication waiting,
  `SIGTERM` (Windows: an HTTP route that calls the same handler) starts the app's graceful
  shutdown, which runs a cleanup fiber (a Mongo write and read) and exits with code 0. Required:
  the handler saw the parked fibers, the cleanup finished, exit code 0, no crash, the parked calls
  end with the disconnect, and no server process is left.

## Lanes of the core scenario

Every operation carries a unique token. The server checks, before and after each suspension,
`Meteor.userId()`, `this.userId`, `this.connection.id`, that the current Meteor invocation is
its own, a `Meteor.EnvironmentVariable` and an `AsyncLocalStorage` store; a mismatch is a
violation (logged as `SOAK_VIOLATION`, counted, returned as a `soak-violation` error). The
client checks the token, its own user id and its own connection id in every answer, plus:

| lane       | what it does                                                                                                                                                                                                                                                                                                                                                             | checked                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| crud       | authenticated method: insert, find, update, wait, find, fetch, shared counter `$inc`, remove, through a `Fiber.wrap`'d collection layer                                                                                                                                                                                                                                  | owner, revision, value; acknowledged writes reconciled with the shared counter at every drain                                                                                              |
| context    | waits on timers, Mongo and a rejected promise; nested `withValue`/`als.run` scopes, a throw inside one, large allocations                                                                                                                                                                                                                                                | identity after every wait; outer values restored                                                                                                                                           |
| wrap       | shared helper `priceFor(repo, id)` with a `Fiber.wrap`'d prototype method; plain values, a receiver (`this`), a rejecting wrapped function                                                                                                                                                                                                                               | price, receiver, exactly one underlying call for the rejection                                                                                                                             |
| http       | `WebApp.handlers` route with Mongo and the same shared helper, tenant in the scopes                                                                                                                                                                                                                                                                                      | status, owner, price; counted into the shared counter                                                                                                                                      |
| fetch      | outbound `fetch()` (Node's, undici with wasm) and node-fetch, from methods and HTTP routes: delayed, chunked, 503, malformed JSON, aborted by `AbortSignal.timeout`                                                                                                                                                                                                      | body token, status, error names (`SyntaxError`, `TimeoutError`)                                                                                                                            |
| errors     | `Meteor.Error` before and after a suspension, plain `Error` before and after, a rejecting wrapped function, a duplicate key, a `check` failure, a publication that throws after a suspension                                                                                                                                                                             | DDP error shape (plain errors sanitised to 500, `Match failed` 400), `finally` ran exactly once, the next call on the connection works                                                     |
| unblock    | a method that calls `this.unblock()` and waits for a gate that only the next method on the same connection opens; and a method without it, which the next one must find finished                                                                                                                                                                                         | overlap with `unblock`, order without it                                                                                                                                                   |
| background | `Meteor.defer` and `Meteor.setTimeout` callbacks start their own `Fiber.run` and write a job record                                                                                                                                                                                                                                                                      | ran once, outside a fiber at entry, environment variable and ALS token carried over, no method invocation, the callback's own ALS store after a wait                                       |
| fanout     | nested `Fiber.run` tree (width 2-4, depth 2-3), children change the environment variable, one leaf may throw                                                                                                                                                                                                                                                             | sum, leaf count, stack-held data, child scopes isolated from the parent                                                                                                                    |
| calls      | `Meteor.callAsync` through `Fiber.wrap` from a method, and a call over `DDP.connect` from the server to itself                                                                                                                                                                                                                                                           | inner user and connection, a distinct connection for server-to-server DDP                                                                                                                  |
| email      | `Email.sendAsync` through `Fiber.wrap`, captured by `Email.customTransport`                                                                                                                                                                                                                                                                                              | delivered once                                                                                                                                                                             |
| board      | publication that calls `this.unblock()`, awaits an authorisation lookup in a fiber and returns a cursor; stamp a document, unsubscribe; 15% stop before ready                                                                                                                                                                                                            | documents at ready, the stamp arrives, nothing left after `nosub`; any document of another user fails at once                                                                              |
| manual     | manual publication over `observeChangesAsync` or `observeAsync`, enrichment of each document in its own fiber, `onStop`; 20% stop during setup                                                                                                                                                                                                                           | documents at ready, enrichment, the stamp arrives, nothing left; observers stopped (drain)                                                                                                 |
| stream     | method opens `rawCollection().watch()`, writes tagged events, reads them with bounded waits, waits once more until a timeout, closes                                                                                                                                                                                                                                     | events in order, nothing extra                                                                                                                                                             |
| streamPub  | publication whose fiber waits on `changeStream.next()` and publishes events; `onStop` closes the stream                                                                                                                                                                                                                                                                  | events delivered; the waiting fiber ends after the close (drain)                                                                                                                           |
| worker     | job of 5-20 fibers in one of 3 worker threads, each with its own ALS token; workers are recycled after 40 jobs, and each burst starts one that is terminated with 5 fibers parked                                                                                                                                                                                        | results, worker stats identity, pool size inherited and stack size shared at creation, per-worker pool size (one worker uses 8)                                                            |
| refusal    | each refusal from real Meteor code: wrapped call from a Meteor timer outside a fiber, in `AsyncResource.runInAsyncScope`, in `vm`, from `Runtime.evaluate` (inspector), `Fiber.run(async ...)`, a promise returned after a suspension, a late rejection of a refused await, `require()` of a module another fiber is loading, `Fiber.setStackSize` after the first fiber | the exact code, zero calls of the wrapped function, the fiber still suspends afterwards, the refused-await handler got late rejections exactly once, the next call on the connection works |
| process    | `process.emit` of a test event inside a fiber and outside one, an unhandled rejection and an uncaught exception handled by listeners that start fibers                                                                                                                                                                                                                   | handled once, `Fiber.inFiber()` at listener entry, one listener                                                                                                                            |
| login      | a fresh connection logs in by resume token or password, or as a user that `validateLoginAttempt` refuses                                                                                                                                                                                                                                                                 | user id, `whoami`; `onLogin` and `validateLoginAttempt` (both run in fibers) counted against the client at every drain                                                                     |
| long       | cohort of 8 methods (`--short`: 4) parked 5-45 s (`--short`: 2-8 s) with 64 KiB of stack-held data                                                                                                                                                                                                                                                                       | data intact after the wait                                                                                                                                                                 |
| burst      | a method starting 250 fibers that wait on one gate, plus 150 parked methods across connections                                                                                                                                                                                                                                                                           | peak `live` above 250, all results                                                                                                                                                         |

Accounts hooks (`onCreateUser`, `validateLoginAttempt`, `onLogin`), `Meteor.startup` (seeding
users and documents in a fiber), `Meteor.settings` (a per-run nonce), `Meteor.setInterval`
housekeeping in fibers and the `check` package run in every scenario.

## Invariants

- **Correctness**: any wrong identity or result, any document of another user, any
  `SOAK_VIOLATION`, unhandled rejection, uncaught exception, unexpected refused await or
  `ERR_FIBER_*` in the server output fails the run at once.
- **Crashes and stalls**: a server exit or signal, a restart (the boot id changes), "Your
  application is crashing", a crash message, an operation without an answer within its deadline
  (20 s, long waits their duration plus 20 s), the stats route missing 3 heartbeats in a row
  (5 s each) or no completed operation for 60 s fail the run.
- **Always**: `fibersCreated === live + pooled + released` and `pooled <= poolSize`, sampled from
  `/soak/stats`, which answers outside any fiber, every 5 s and at every drain.
- **Drains** (after the warm-up, then about every sixth of the run, and at the end): stop
  admitting operations, wait for the ones in flight, pause the server's own background work, then
  require three consecutive samples one second apart with `live === 0`, nothing pending (timer
  jobs, enrichment fibers, observers, change streams and their fibers, long methods, worker jobs)
  and exactly 3 responsive workers, each idle with its own stats identity, its expected pool
  size and no refused await. Then a forced GC (the server runs with
  `SERVER_NODE_OPTIONS=--expose-gc`) and a memory sample. While no operation has failed: the
  ledger (one document per acknowledged write, so a duplicate effect is a duplicate key) must
  hold exactly the writes acknowledged since the last drain, the shared `$inc` counter must equal
  all acknowledged writes, and the login hooks must match the client's logins (as totals).
- **Memory**: the baseline is the first drain, after the warm-up, which includes a burst. A
  metric fails when its growth to the last drain exceeds its limit and the lowest of the last
  third of the drains is above the highest of the first third (still rising): heap used
  `max(16 MiB, 10% of the baseline)`, RSS `max(64 MiB, 15%)`. The slope is reported. With less
  than 20 minutes between baseline and the last drain, memory is reported as indicative only.
- **Reuse**: finished fibers are reused, so `fibersCreated` is the high-water mark of live fibers
  however many operations ran: it must stay within `1.5 x` the highest concurrency observed plus
  64; with 5 drains or more it must level off (at most `max(32, 10%)` growth over the second half,
  indicative under 20 minutes); and when the peak exceeded the pool, stacks must have been
  released.
- **Workers**: an unexpected worker exit fails; a retiring worker must be idle, consistent, with
  its pool size and no refused await before it is let go; a worker terminated with 5 fibers
  parked must report them and exit with code 1.
- **Coverage**: every selected lane, the long cohort and the bursts must have completed
  operations, and every refusal probe must have passed at least once; skipped operations (a busy
  lock or probe) are counted separately and never count as passes.
- **Reload**: lost connections and timeouts are tolerated only between a server edit and the
  recovery check after it; recovery pauses the other loops and requires, per connection, a
  reconnect, a resume login with the same user id, a full board subscription with its own
  documents and an identity-checked call. Client-only edits tolerate nothing.

## Meteor issues found (to report upstream)

None of these involves `@vlasky/fibers`; each was confirmed without it or happens before the app
starts.

1. **A publication's `this.unblock()` leaks its invocation into later methods** (ddp-server 3.6.3,
   Meteor 3.6.4). After a publication calls `this.unblock()`, the methods that the same
   connection runs next see `DDP._CurrentPublicationInvocation` set to that publication, and so
   do their `Meteor.defer` / `Meteor.setTimeout` callbacks, where `Meteor.userId()` should throw
   (timers clear the method invocation) but returns the publication's user. Reproduction without
   fibers:

   ```js
   // server/main.js of a new app (meteor create --bare; meteor add ddp)
   import { Meteor } from "meteor/meteor";
   import { DDP } from "meteor/ddp";
   Meteor.publish("p", async function (useUnblock) {
     if (useUnblock) this.unblock();
     await new Promise((ok) => setTimeout(ok, 50));
     this.ready();
   });
   Meteor.methods({
     m() {
       const pub = DDP._CurrentPublicationInvocation.get();
       return new Promise((ok) =>
         Meteor.defer(() =>
           ok({ inMethod: pub?._name ?? null, inDefer: DDP._CurrentPublicationInvocation.get()?._name ?? null }),
         ),
       );
     },
   });
   ```

   On one DDP connection, `sub p(false)` then `method m` returns `{inMethod: null, inDefer: null}`;
   `sub p(true)` then `method m` returns `{inMethod: "p", inDefer: "p"}`. The unblocked
   publication evidently lets the session process the next message inside the publication's
   async context. The soak's background lane accepts this only for the connection's own user and
   reports how often it happened.

2. **accounts-password does not install on Windows with Visual Studio 2026** (Meteor 3.6.4,
   accounts-password 3.3.5). Adding the package rebuilds argon2 with
   `npm rebuild --update-binary`; the node-gyp in Meteor's bundle fails on GitHub's
   `windows-latest` (Visual Studio 18 at `C:\Program Files\Microsoft Visual Studio\18\Enterprise`)
   with `find VS unknown version "undefined"` and `Could not find any Visual Studio`. With Visual
   Studio 2022 (`windows-2022`) it builds.

3. **accounts-password's argon2 rebuild needs a `cross-env` it does not ship** (Meteor 3.5.2).
   Adding the package on Windows fails with `'cross-env' is not recognized as an internal or
   external command` while running argon2's `cross-env ZERO_AR_DATE=1 node-gyp-build`. The
   workflow installs `cross-env` globally on Windows before `meteor add`.

### How the soak keeps issue 1 apart from a fibers isolation failure

The leak goes both ways (a method's `this.unblock()` leaks into a later subscription on the
connection too), and combined with a login change on the same connection (`setUserId`) it can
show a different user's id. The soak never combines the two: each core connection logs in once,
before any of its operations, and never again; re-logins (the login lane, reload recovery) use a
fresh connection or a new one after a restart. So on any connection the leak can only show that
connection's own user. Every identity check (the server's `verify()` and the client's check of
the user id and connection id in every answer) therefore keeps failing the run for any other
user, as a fibers isolation failure. The only tolerance is in the background lane: a Meteor timer
callback may see its own user through a leaked publication invocation (the snapshot must name a
publication of that connection, and the user must be the connection's), which is counted and
reported as the "known Meteor ddp-server unblock leak" warning, never as a pass of a check that
expected another user.

If `meteor add accounts-password` still fails on Windows, the driver falls back to accounts-base
with a login handler of the app's own (the same hooks and resume logins run), and the report says
so in a "warn" line; it is a last resort, since legacy apps use accounts-password.

## Other Meteor behaviour the soak accounts for

- Meteor's `fetch` package assigns its export (node-fetch) to the global `fetch` of the whole
  server. The soak app leaves the package out, so `fetch()` is Node's (undici, which runs wasm,
  the case the package's `--no-wasm-code-gc` is for), and installs node-fetch to cover the
  library behind the package.

## Not covered

- Meteor's legacy `http` package (`HTTP.call`): its latest release is for Meteor 2 and Meteor 3
  replaced it with `fetch`; the soak covers both `fetch` implementations instead.
- Real mail delivery and other external services: email goes to `Email.customTransport`.
- A production bundle (`meteor build`) with a separate Mongo: the soak runs `meteor run`, as the
  smoke test does, which also makes the reload scenario possible.
- `Fiber.setPoolSize(0)` or a small pool for the main thread is an option (`--pool-size`), not
  part of the default run.
