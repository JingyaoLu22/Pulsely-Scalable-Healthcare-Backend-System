# Chapter 9 — TypeScript for Backend & the JVM/Java Concurrency Contrast

> **Part II · The Node.js Runtime** | **Prerequisites:** [Ch 7](ch07-event-loop-libuv-async.md)–[Ch 8](ch08-node-deeper-streams-memory-workers.md) | **Builds:** types as boundary contracts; the thread-per-request vs event-loop tradeoff

The runtime is concrete to you now: one thread runs your JavaScript, libuv does your I/O, and the heap is a fixed-size reservoir you can overflow. You've seen *how* Node executes. This chapter is about two promises that runtime can't keep on its own, and what you do about them. The first promise is the one your type checker makes — `req.body` is a `CreateClaim` — and breaks the instant a byte arrives from the network. The second is the one tutorials make on Node's behalf — "it's fast, it's concurrent" — and breaks the instant you do real CPU work, or the instant you ask why a *different* runtime, the JVM, made the opposite bet and lived to tell about it.

These two halves of the chapter look unrelated. They are the same idea wearing two coats. Both are about **trust and blocking**: who you trust with your data (the type boundary) and who you trust with your thread (the concurrency model). A backend is an authority over shared state accessed concurrently by untrusted callers — a sentence you've met before. "Untrusted" is the type half. "Concurrently" is the threading half. Get both reflexive and you can read a Node service, a Spring service, or a Loom service and know, immediately, where it will hurt.

This is a code-heavier chapter than most of Part II, because the contracts only become real when you can see the gate that enforces them.

---

## 1. The problem: the type that lied and the thread everyone shares

It's 2:14 a.m. The Pulsely claims dashboard shows a row that shouldn't exist: a claim with a total charge of `NaN`. Not zero, and not a negative amount a claim scrubber would have rejected. `NaN` compares false to everything and sorts unpredictably. Worse, it serializes to `null` in some JSON encoders and to the literal string `"NaN"` in others — and the claims reconciliation job has been quietly skipping it for six hours, because `total > 0` is false for `NaN`.

You trace it back. A mobile client — an old build, or a flaky serializer, it doesn't matter which — sent `{"chargeAmount": "150.00", "units": 2}`. A string where a number belonged. The handler was typed. The DTO said `chargeAmount: number`. And the handler did the obvious thing:

```ts
const total = body.chargeAmount * body.units; // "150.00" * 2  →  NaN
```

No exception. No 400. TypeScript was *certain* `body.chargeAmount` was a `number`, because somewhere upstream a developer wrote `req.body as CreateClaim` and the compiler believed it. JavaScript multiplied a string by a number, produced `NaN`, and the corrupt value flowed three hops downstream before anything noticed — by which point the stack trace pointed at the reconciliation job, not at the boundary where the lie entered. You spend the night not fixing a bug but *finding* one, because the type system told you the data was clean exactly where it wasn't.

Here is the uncomfortable lesson, and it is the twin of one you've already met: *anything computed or asserted on the client is a claim, not a fact.* Here the same lesson wears a compiler's face: **any type asserted at a boundary is a claim, not a fact.** `as CreateClaim` is a promise *to the compiler*, not a guarantee *about the bytes on the wire*. TypeScript's types are erased before your code ever runs — by the time a request arrives, there is no `CreateClaim`, no `number`, nothing to check. The type system is a beautiful, powerful, completely compile-time thing, and the network is a runtime thing, and the boundary between your service and the world is precisely where those two facts collide.

Now the second half of the problem, and watch how it's the same shape. While you were debugging, you noticed something worse in the metrics. During the incident window, *every* Pulsely endpoint slowed down — login, the provider worklist, health checks — not just the claims path. One handler had been doing a synchronous, attacker-shaped `JSON.parse` on an oversized body, and because Node runs all your JavaScript on **one thread**, that one handler's CPU burst was *everyone's* outage. A misbehaving input didn't just corrupt one claim; through the event loop, it degraded the whole process.

> 🧭 **Mental model.** The two failures share a root. Bad *data* crosses the **trust boundary** and corrupts state. Bad *work* crosses the **blocking boundary** and starves the thread everyone shares. You cannot reason about backend safety in Node while ignoring either, because the runtime ties them together: one unbounded, untrusted input can both corrupt a value *and* freeze the loop. The type system guards the first boundary; your discipline about what runs on the loop guards the second.

The pivoter's trap makes both worse. If you came from frontend TypeScript, the data was already in memory, already shaped, and `T` meant `T` — there was no hostile network between you and your objects. If you came from Java or Python, the runtime checked types for you, and a string where a number belonged threw a `ClassCastException` or a `TypeError` loudly, at the door. Backend TypeScript has neither safety net. The compiler erases its checks, and the runtime doesn't add any back. Between those two facts is a gap exactly the width of a malformed request, and this chapter is about closing it.

---

## 2. The mental model: a perimeter of gates, and one kitchen with two staffing plans

Hold two pictures. The first is about data; the second is about execution. They are the two boundaries from §1, drawn.

### Types as a perimeter, not a paint job

Picture your service as a trusted core surrounded by a hostile perimeter. The core is your domain logic — the place where, if a value is a `ChargeAmount`, it is *genuinely* a valid amount and you may multiply it without fear. The perimeter is every place data enters from somewhere you don't control:

```
                         UNTRUSTED EDGES
   HTTP body ─┐
   query params ─┤
   headers ─┤        ┌──────── parse gate ────────┐
   cookies ─┼──────▶ │  unknown ──▶ domain type    │ ──▶  TRUSTED CORE
   env vars ─┤        │  (validate + narrow + brand)│      (business logic
   DB rows ─┤        └─────────────────────────────┘       may trust types)
   queue msgs ─┤
   3rd-party ─┘            every inbound arrow
   API resp.               MUST pass a gate
```

Every arrow crossing inward must pass through a **parse gate** that converts `unknown` into a domain type. Not a type *assertion* — an actual runtime check that either produces a value you can trust or fails loudly at the edge, where the stack trace still points at the cause. Types in your core are a contract you've *earned* by parsing at the perimeter. Types at the perimeter, asserted without a check, are paint over rust.

Notice what counts as an edge. The HTTP body is obvious. But the query string is an edge (`?limit=10` is the string `"10"`). Headers are an edge. So are environment variables — `process.env.CLEARINGHOUSE_API_KEY` is typed `string | undefined`, which is TypeScript admitting it has no idea what's there. So are rows from *your own database*, if their shape can drift from your types via migrations or another service writing the same table. So are responses from third-party APIs you don't control — a payer's eligibility (271) response, a clearinghouse remittance, a lab result callback. Anywhere a value enters your process without having passed through a gate you wrote, it's `unknown` wearing a costume.

### Parse, don't validate

There's a discipline that makes the perimeter actually hold, and it has a name worth memorizing: **parse, don't validate.**

A *validator* answers a yes/no question and hands you back exactly what you gave it. `isValidClaim(body)` returns `true`, and you still hold the loose, untrusted `body` — nothing about its *type* changed, so every function downstream has to wonder, again, whether it's valid. A *parser* answers a different question: it returns a *new, narrower value of a new type*, or it fails. `parseClaim(body)` returns a `ValidatedClaim` or throws. Once you hold a `ValidatedClaim`, the type system itself guarantees no unparsed body can reach the code below — illegal states have become *unrepresentable*, not merely *unlikely*.

> 🔑 **The boundary invariant.** No untrusted value reaches business logic without passing through a runtime parse that *produces a compile-time-known type*. The parse is the only place the compile-time world and the runtime world are allowed to disagree — and the parse is where you make them agree, by checking the bytes and minting a type. Below the gate, code trusts types freely. Above the gate, nothing is a type yet; everything is `unknown`. This single rule is the spine of the whole first half of the chapter.

### One kitchen, two staffing plans

Now the execution picture. A web service is a kitchen taking many orders at once. There are two ways to staff it, and Node and the JVM each picked one as a default.

**Thread-per-request** (the classic JVM/Spring model): hire one cook per order. When a cook has to wait for the oven — a slow database query, an eligibility check against a payer — that cook *stands there blocking*, and the OS simply schedules a different cook for a different order. Blocking is fine because there's always another cook. The cost is that cooks are expensive (each OS thread holds about a megabyte of stack and burns kernel scheduling time), so you can only afford a few hundred of them, and they need to coordinate when they touch the same ingredients (locks, the memory model).

**Event loop** (the Node model, which you've already worked through in detail): hire one hyper-fast cook who must *never stand still*. When this cook needs the oven, they don't wait — they start the oven, set a reminder, and immediately serve the next order. The kitchen handles thousands of in-flight orders with one cook precisely *because* that cook never blocks. The catch is the whole reason §1 happened: the moment this single cook does something slow themselves — chopping vegetables by hand, a CPU-bound `JSON.parse` — *every* order waits, because there is no other cook.

> 🧭 **Mental model.** Same throughput goal, opposite failure mode. Thread-per-request *isolates* a slow request (it blocks one cook of many) but caps you at the number of cooks you can afford. The event loop *shares* one cook across thousands of requests (cheap, high concurrency) but has no isolation — one slow operation is *everyone's* slow operation. Neither is "faster." They fail differently, and choosing between them is choosing which failure you can live with.

The unifying idea, one more time, because it's the thesis of the chapter: both halves are about *who you trust and when you block*. Trust boundaries decide which data you let into your core. Blocking boundaries decide what work you let onto your thread. A senior backend engineer guards both reflexively.

---

## 3. Theory & invariants

Mental models tell you how to picture things. Invariants tell you what must stay true no matter what. This chapter has two families of them — one for types, one for threads — and they rhyme.

### Structural vs nominal typing

The first thing to understand about TypeScript is that it types by **shape**, not by **name**. This is *structural typing*, and it's the opposite of Java's *nominal typing*.

In Java, a value is a `CreateEncounter` only if its class was *declared* to be one — `class CreateEncounter implements ...`. The name is the identity. In TypeScript, anything with the right fields *is* the type, declaration or not:

```ts
interface CreateEncounter { reason: string; durationMinutes: number; }

const fromJson: unknown = JSON.parse(raw);
const encounter = fromJson as CreateEncounter; // compiler: "shape matches? then it's a CreateEncounter"
```

Structural typing is wonderful for refactoring and for writing code that doesn't care where a value came from. But it's also *exactly why a raw parsed JSON can masquerade as a DTO*. The compiler will happily accept an object with the right fields — and it will also happily accept an object with the right fields *plus extra ones it never told you about*, because having more than required still satisfies the shape. That extra-field permissiveness is a security problem we'll weaponize against ourselves in §8 (the `role: "admin"` over-post).

When structural typing's looseness is dangerous — usually for identifiers and validated values — you reintroduce nominal-style guarantees with **branded types**:

```ts
type PatientId = string & { readonly __brand: 'PatientId' };     // a string the compiler treats as distinct
type EncounterId = string & { readonly __brand: 'EncounterId' };

function loadEncounter(id: EncounterId) { /* ... */ }
const p: PatientId = makePatientId(raw);
loadEncounter(p); // ✗ compile error: a PatientId is not an EncounterId, even though both are strings
```

The brand exists only at compile time (it's erased), but it's enough to stop you passing a patient ID where an encounter ID belongs — a bug structural typing would otherwise wave through because both are "just strings." In a system where confusing two identifiers can attach one patient's note to another patient's chart, that guarantee is not cosmetic.

### Soundness and the escape hatches

TypeScript is, by deliberate design, **unsound** in specific places. Soundness would mean "if it compiles, the types are correct at runtime" — and TypeScript trades some of that away for ergonomics and for compatibility with the wild JavaScript ecosystem. The unsound spots are the escape hatches, and you must know them by name because *each one is a hole in your perimeter*:

- **`any`** — turns off type checking entirely, and *infects* everything it touches. A single `any` at a boundary can silently disable checking across a whole module.
- **`as`** — a type *assertion*: "trust me, compiler." It performs no runtime check. Every `as` is an unaudited claim.
- **`!`** (non-null assertion) — "this isn't null, I promise." Often it is.
- **Index access** — `arr[i]` is typed as `T`, not `T | undefined`, even though the index might be out of bounds (until you turn on `noUncheckedIndexedAccess`).
- **Function parameter bivariance** and a few other corners — edge cases, but real.

> 🔑 **Every `as` and `any` is an unaudited trust assertion — so count them.** They are not forbidden; sometimes you genuinely know more than the compiler. But they are your **boundary risk surface**, and a security review of a TypeScript service is, in large part, a tour of its assertions. The healthy ones live *inside* a parse gate, right after a runtime check has earned the assertion. The dangerous ones live at the perimeter, asserting type onto bytes nobody checked. We'll grep for them in §9.

### `unknown` vs `any`: the two faces of "I don't know what this is"

These look similar and are opposites. `any` says "I don't know what this is, so check *nothing* and let it go anywhere." `unknown` says "I don't know what this is, so let it go *nowhere* until you prove what it is." `any` is permissive and infectious; `unknown` is restrictive and contained.

```ts
function handle(input: any) { input.foo.bar(); }        // compiles, may explode at runtime
function handle(input: unknown) { input.foo.bar(); }    // ✗ compile error: prove it's an object first
```

> 🔑 **Untrusted input enters as `unknown`, never `any`.** `unknown` is the type that *forces* a parse — you cannot use the value until you've narrowed it, which is exactly the discipline you want at a boundary. `any` is the type that *skips* the parse, which is exactly the bug. Type your request bodies, your `JSON.parse` results, your `catch` clauses, and your `process.env` reads as `unknown` (or a schema that produces a real type), and let the compiler march you to a gate.

### Narrowing, discriminated unions, and exhaustiveness

The mechanism that turns `unknown` into something usable is **narrowing** — the compiler tracking, through control flow, what a value *must* be:

```ts
function describe(x: unknown): string {
  if (typeof x === 'string') return x.toUpperCase(); // narrowed to string here
  if (typeof x === 'number') return x.toFixed(2);    // narrowed to number here
  return 'unknown';
}
```

For modeling domain variants — say, the lifecycle of an encounter as it moves through its state machine — **discriminated unions** turn a `kind` tag into something the compiler can check exhaustively:

```ts
type EncounterEvent =
  | { kind: 'scheduled'; encounterId: EncounterId }
  | { kind: 'signed'; encounterId: EncounterId; signedBy: ProviderId }
  | { kind: 'cancelled'; encounterId: EncounterId };

function handle(e: EncounterEvent) {
  switch (e.kind) {
    case 'scheduled': return /* ... */;
    case 'signed':    return /* e.signedBy is available only here */;
    case 'cancelled': return /* ... */;
    default: { const _exhaustive: never = e; return _exhaustive; } // ✗ build fails if a case is unhandled
  }
}
```

That `never` line is a small piece of magic worth internalizing: if someone adds a fourth `kind` (say `'amended'`, for a co-signed addendum) and forgets a case, `e` will not be `never` in the default, and the build will *fail*. The compiler forces you to handle every variant — which, when the variants are clinical state transitions, is the difference between a signed note and a silently dropped one.

> 🔑 **Keep compile-time and runtime types in sync by deriving one from the other.** The deadliest drift in a typed backend is a validator and a type that disagree — the schema accepts a field the type doesn't mention, or the type promises a field the schema never checks. The fix is to have a *single source of truth*: write the schema, and *infer* the static type from it (`z.infer<typeof Schema>`), so a field added to the validator automatically appears in the type and cannot be forgotten. Compile-time and runtime types are then the same fact stated once, in two registers.

### Concurrency invariants

Now the threading family, and the central one is the reason Node feels simple until it doesn't:

> 🔑 **Run-to-completion invariant.** In Node, a synchronous block of JavaScript runs to completion (or to an `await`) without being preempted mid-statement. Nothing interrupts your function between two lines. This is the guarantee that makes in-process shared state **data-race-free for free**: a `Map` you mutate across requests can't be corrupted by a concurrent mutation, because there *is* no concurrent mutation — there's one thread, taking turns. It is also the trap: because no one can interrupt you, *you* are responsible for yielding, and a callback that never yields starves every other callback.

The JVM gives you no such guarantee. With true threads running in parallel on multiple cores, two threads *can* touch the same field at the same instant — and here's the part that has no equivalent in your day-to-day: each CPU core has its own cache, so one thread's write can be *invisible* to another thread on another core until it's flushed to shared memory. To make threads agree on what happened, the JVM needs machinery:

- **locks** (`synchronized` blocks) — only one thread inside a guarded block at a time, so writes don't interleave;
- **`volatile`** — mark a field so a write to it is made visible to other cores *immediately*, instead of sitting in one core's private cache;
- the **Java Memory Model** — the rulebook that says *which* writes one thread is guaranteed to see from another (its "happens-before" rules).

In plain terms: on the JVM you must actively make threads agree on reality; in Node you never do, because there is only one thread and no second cache to disagree with. None of that apparatus exists in your Node code, and skipping it is a real cognitive saving.

> 🔑 **The concurrency trade, stated as an invariant.** Node buys you data-race freedom on in-process state and pays for it with "never block the loop." The JVM buys you blocking-friendly, sequential-feeling code and pays for it with memory-model complexity and the cost of real threads. Each runtime made a coherent bet; neither got something for nothing.

> 📎 **Borrowed on credit: transactions.** The data-race-freedom above is about *in-process memory* — the `Map` in your handler. It says nothing about two requests racing to update the *same database row* (two front-desk staff grabbing the same 9:00 slot, or the same claim submitted twice). That race lives in the database and is settled by transactions and isolation levels, which are owned by [Chapter 17](../part-4-data-and-storage/ch17-transactions-acid-isolation.md). For now, hold the line: Node's single thread protects your *in-memory* state, not your *durable* state. Durable state needs its own serialization mechanism, and that mechanism is not the event loop.

---

## 4. Under the hood: erasure, two roads to validation, and three concurrency machines

### Type erasure, concretely

Run `tsc` and two things happen, in order: it type-checks, then it *strips the types* and emits plain JavaScript. The emitted JS has no `interface`, no `type`, no generics, no `as`. Consider:

```ts
interface CreateEncounter { reason: string; durationMinutes: number; }
function schedule(input: CreateEncounter) { return input.durationMinutes; }
```

The emitted JavaScript is, essentially:

```js
function schedule(input) { return input.durationMinutes; }
```

The `CreateEncounter` is *gone*. There is nothing at runtime that knows `input` was supposed to be a `CreateEncounter`, nothing to check `durationMinutes` against, nothing to reject a string. **Generics, interfaces, and assertions produce zero runtime artifacts.** This is not a TypeScript limitation to lament; it's the design — types are a checking pass, not a runtime layer, which is why TS has near-zero runtime cost and can compile to ordinary JS. But it's *also* exactly why the perimeter needs real, hand-written runtime checks: there is nothing to check at runtime unless *you* write it.

The one exception worth knowing: **decorators with `reflect-metadata`** *do* emit real runtime metadata. When you enable `emitDecoratorMetadata`, `tsc` writes the parameter and property types into the compiled output as metadata that libraries can read back. This is *how* class-validator and NestJS recover type information at runtime — they're not reading erased types, they're reading metadata the compiler was told to preserve. It's the seam through which one whole family of validation libraries reaches.

### Two roads to runtime validation

That seam produces two distinct philosophies for closing the boundary, and you'll meet both in real Node codebases. Both matter here because a claim, an encounter, or an eligibility response is exactly the kind of externally-supplied payload you must never trust unparsed.

**Road A — schema-first** (Zod and its kin). You write a schema as a value, and the static type is *inferred from the schema*. The schema is the single source of truth; the type is a shadow of it.

```ts
import { z } from 'zod';

const CreateClaim = z.object({
  encounterId: z.string().uuid(),
  chargeAmountCents: z.number().int().positive(),
  // coerce stringy input from sloppy clients, then validate the result:
  units: z.coerce.number().int().min(1).max(999),
}).strict();                              // .strict() → reject unknown keys (closes the over-post hole)

type CreateClaim = z.infer<typeof CreateClaim>;  // the type IS the schema, inferred

function parseCreateClaim(raw: unknown): CreateClaim {
  return CreateClaim.parse(raw);          // returns the typed value, or throws ZodError
}
```

Notice three things this buys you at once: the `"150.00"` incident from §1 is dead (`z.coerce.number()` turns the string into a number and then *validates* it, rejecting genuine garbage rather than silently producing `NaN`); the static type and the runtime check *cannot drift*, because the type is derived from the check; and `.strict()` slams the door on extra fields. The parse returns a `CreateClaim` — a real, narrowed, trustworthy type — from an `unknown`. That's parse-don't-validate in one function.

**Road B — class-first** (class-validator + class-transformer, the NestJS default). The class is the source of truth, and decorators carry the rules; the runtime metadata from `emitDecoratorMetadata` is what makes it work:

```ts
import { IsUUID, IsInt, IsPositive } from 'class-validator';

class CreateClaimDto {
  @IsUUID() encounterId!: string;
  @IsInt() @IsPositive() chargeAmountCents!: number;
}
```

A NestJS `ValidationPipe` reads those decorators at runtime and validates the incoming body before it reaches your handler. The tradeoff between the two roads: schema-first gives you single-source inference and framework independence (great for shared contracts and libraries — an eligibility or claim schema you reuse across services); class-first gives you tight integration with a dependency-injection framework and decorator-driven ergonomics. In a Pulsely-shaped system where several clinical services (scheduling, charting, RCM) each own a slice of the domain, this choice tends to fall out of how you've drawn your service boundaries — a schema you can share as a package versus a DTO welded to one service's DI container.

> 📎 **Borrowed on credit: dependency injection.** Why a framework would prefer class-first validation — why decorators, pipes, and providers fit together — is a story about *dependency injection and application architecture*, and it belongs to NestJS in [Chapter 14](../part-3-apis-as-contracts/ch14-nestjs-di-application-architecture.md). Here we only note that the choice of validation road is downstream of your framework choice; we don't yet justify the framework.

### The event loop, just enough to connect it to blocking

You've already worked through the loop in full; here we only need the one fact that ties it to this chapter's blocking story. Your JavaScript runs on a single thread that cycles through phases (timers → pending callbacks → poll → check → close), draining the Promise microtask queue between callbacks. An `await` does **not** block this thread — it suspends your function and schedules its resumption as a microtask when the awaited thing settles, freeing the loop to do other work in the meantime. That's why ten thousand `await`-ing requests cost almost nothing.

But a `JSON.parse` of a 20 MB body *does* block, because it's CPU work that runs *on the loop thread* with no `await` to yield at. The distinction is the whole game: **async I/O is offloaded; synchronous CPU work runs on the loop and freezes it.** An `await` is a yield point; a tight computation is not. If it helps, the mental model is the same one behind React's `AbortController`: a well-behaved async call yields control and can be walked away from, while a synchronous loop simply holds the thread hostage until it's done.

### libuv's hidden threadpool — "single-threaded" with an asterisk

Here's the surprise that catches people who think "Node is single-threaded" is the whole truth: Node *does* have OS threads. libuv keeps a small worker pool — **4 threads by default** (`UV_THREADPOOL_SIZE`) — used for the operations the OS has no good async API for: most `fs` calls, `dns.lookup`, `crypto` (`pbkdf2`, `scrypt`, `bcrypt`'s native binding), and `zlib`. Network I/O does *not* use this pool — sockets are handled asynchronously by the operating-system kernel itself: the OS notifies Node when data is ready instead of making a thread sit and wait. (`epoll` on Linux, `kqueue` on macOS/BSD, and `IOCP` on Windows are just each OS's name for this same "tell me when the socket is ready" mechanism.) So when an auth storm fires a flood of `bcrypt` hashes, those land on the 4-thread pool, and once all 4 are busy hashing, *unrelated* `fs` and DNS work *queues behind them* — and latency climbs on endpoints that never touch crypto, even though CPU isn't maxed. "Single-threaded" is true for *your JavaScript*; it's false for the I/O machinery beneath it, and the gap between those two facts is a production incident waiting to happen.

### The JVM model: thread-per-request

Now the contrast lens, which exists to make Node's bets legible by showing the road not taken. The classic Spring MVC model puts **one OS thread per in-flight request**, drawn from a connector pool (Tomcat or Jetty, conventionally around 200 threads). Blocking I/O is not just tolerated, it's *the normal style*: when a request thread calls the database with blocking JDBC and waits, the OS simply *parks* that thread and schedules a different request thread onto the core. Sequential, blocking code reads naturally — `var patient = repo.findById(id); var encounters = repo.encountersFor(patient);` — with no callbacks, no `await`, no loop to avoid blocking.

The cost is the threads themselves. A platform (OS) thread carries roughly a megabyte of stack and real kernel scheduling overhead, so a few thousand is the practical ceiling. Past that, you're spending memory on stacks and CPU on context switches instead of on work. And because requests run truly in parallel, shared mutable state needs locks and the memory model — the data-race tax Node doesn't pay.

```
   NODE (event loop)                         JVM / SPRING (thread-per-request)

   ┌──────────────────────────┐              ┌──────────────────────────────┐
   │  ONE loop thread          │              │  ~200 request threads         │
   │  runs ALL your JS          │              │  one per in-flight request    │
   │   ↑ never block me ↑       │              │   each may BLOCK on I/O       │
   ├──────────────────────────┤              │   (OS parks it, runs another) │
   │  libuv pool: 4 threads    │              ├──────────────────────────────┤
   │  fs / dns / crypto / zlib │              │  each thread ≈ 1 MB stack     │
   │  (network bypasses pool)  │              │  ceiling ≈ a few thousand     │
   └──────────────────────────┘              └──────────────────────────────┘
   one slow CPU op = ALL requests slow        one slow op = ONE request slow
   thousands of conns, tiny memory            blocking is fine, threads are dear
```

Here is the same `POST /encounters` handler in both worlds, so the contrast is concrete rather than abstract. Node:

```ts
app.post('/encounters', async (req, res) => {
  const input = parseCreateEncounter(req.body);           // parse gate: unknown → CreateEncounter
  const encounter = await encounterService.create(input); // await yields the loop while I/O runs
  res.status(201).json(encounter);
});
```

Java/Spring, thread-per-request:

```java
@PostMapping("/encounters")
public ResponseEntity<Encounter> create(@Valid @RequestBody CreateEncounterDto dto) {
    Encounter encounter = encounterService.create(dto);   // BLOCKING JDBC; this thread parks and waits
    return ResponseEntity.status(201).body(encounter);
}
```

Read them side by side and the difference is almost invisible in the source and total in the runtime. The Spring version's `encounterService.create` *blocks* the request thread on the database — and that's fine, because another thread serves the next request. The Node version's `await` *yields* the loop — and that's necessary, because there's only one thread and standing still would freeze everyone. The `@Valid` annotation is Spring's parse gate, doing the same job as `parseCreateEncounter`: turning an untrusted body into a checked DTO before the handler trusts it. (The data-race-free advantage Node enjoys is also visible here: in the Spring version, if `encounterService` mutates shared in-memory state, you must reason about two request threads doing it at once.)

### Project Loom: the JVM imports the event loop's efficiency

For a decade the story was clean: "threads are expensive, so for high-concurrency I/O-bound work, use the event loop." **Project Loom** (virtual threads, now standard on modern JVMs) complicates that story, and you owe it to yourself to understand how, because it changes the tradeoff this entire chapter is built around.

A *virtual thread* is a thread the JVM schedules in user space, not the OS. It's cheap — kilobytes, not a megabyte — so you can have *millions* of them. The trick: when a virtual thread makes a blocking call, the JVM *unmounts* it from its underlying *carrier* (platform) thread and mounts a different virtual thread instead. The blocking call still *looks* blocking in your source — `var patient = repo.findById(id);` — but under the hood it yields the carrier thread to other work, exactly as an `await` yields the loop. You write straight-line, blocking-style code and get event-loop-like efficiency for I/O.

```
   Platform threads:   [carrier 1] [carrier 2] [carrier 3] [carrier 4]   ← a few, pinned to cores
                            ↑           ↑           ↑           ↑
   Virtual threads:    VT VT VT VT VT VT VT VT VT VT VT VT VT VT VT ...   ← millions, cheap
                       a blocking call UNMOUNTS its VT and mounts another
```

This is, quite literally, the JVM importing the event loop's "don't pin a thread while waiting on I/O" insight — *while keeping the synchronous, blocking programming model* that thread-per-request developers love. Netty (the JVM's event-loop networking library) had already brought the loop pattern to the JVM for those who wanted it; Loom brings the *efficiency* without making you adopt the callback/reactive *style*. We'll weigh what this does to the "use Node for concurrency" argument in §7 — it's the most important shift in this debate since 2015.

> 📎 **Borrowed on credit: the event-loop derivation.** We are *using* the event loop here, not deriving it — the phases, the microtask draining rules, the libuv internals, the worked execution-order traces all live in [Chapter 7](ch07-event-loop-libuv-async.md). If "the loop drains microtasks between callbacks" or "the poll phase blocks on epoll" feels like an assertion rather than a derivation, that's because it is one here, paid off there.

### GC, on a single thread

One last under-the-hood fact ties the runtimes together at the worst moment: garbage collection — the runtime automatically reclaiming memory you're no longer using. While the garbage collector runs, your one Node thread isn't running *anyone's* handler. So a GC pause in Node is a **latency spike for every in-flight request at once** — not a private memory event, a public one. (This is the young/old-generation collector you already met, doing its cleanup on the loop thread.) The JVM's modern collectors do most of their cleanup on *separate* threads while your code keeps running, so a pause hurts far less — there are several modern low-pause collectors (G1, ZGC, Shenandoah) built for exactly this. The catch: the JVM hands you many more tuning knobs (heap sizing, generation ratios, pause-time goals) that you're now responsible for getting right. The pivoter's takeaway: in Node, *allocation pressure is a tail-latency problem for the whole process*, and reducing per-request allocation is a scale lever, not a micro-optimization.

---

## 5. In production: strictness, one gate, versioned contracts

The teaching version says "parse at the boundary." The production version is a set of specific, boring, non-negotiable defaults. Here's what a Pulsely service actually runs.

**Strict config is the floor, not the goal.** Turn on `strict: true` and then keep going, because the defaults still leave holes:

```jsonc
// tsconfig.json — each flag closes a specific boundary hole
{
  "compilerOptions": {
    "strict": true,                    // null safety, no implicit any, etc.
    "noUncheckedIndexedAccess": true,  // arr[i] is T | undefined — the index-access hole from §3
    "exactOptionalPropertyTypes": true,// optional ≠ "present but undefined"
    "noImplicitOverride": true         // override must be explicit
  }
}
```

And ban the escape hatches in lint, so a stray `any` fails CI instead of rotting in a PR: `@typescript-eslint/no-explicit-any`, plus the `no-unsafe-*` family (`no-unsafe-assignment`, `no-unsafe-call`, `no-unsafe-member-access`). Treat each rule as closing one specific way the perimeter leaks.

**One validation layer, at the edge, producing the handler's input type.** Validate *once*, in middleware (Express) or a pipe/guard (NestJS), *before* the handler runs — and have it hand the parsed type *into* the handler so the handler never re-validates and never sees `unknown`. In NestJS the canonical form is a global `ValidationPipe` with the structural-typing leak explicitly closed:

```ts
app.useGlobalPipes(new ValidationPipe({
  whitelist: true,             // strip properties not in the DTO
  forbidNonWhitelisted: true,  // ...or reject the request if it has extras (kills over-posting)
  transform: true,             // produce real class instances, not bare objects
}));
```

`whitelist` + `forbidNonWhitelisted` is the runtime answer to structural typing's permissiveness from §3: it's the gate that refuses the `role: "admin"` a malicious client appended.

**DTOs are versioned API contracts, not your domain entities.** Keep request/response DTOs *separate* from domain objects and from database models, and map between them explicitly. It feels like boilerplate; it's insurance. Mix them and two bad things happen: every database column you add silently leaks to clients (an `ssn` or `password_hash` column becomes a field in the JSON response — in a HIPAA system, a reportable PHI disclosure), and your public API shape becomes welded to your storage schema so you can't refactor the database without breaking clients. The DTO is the promise you make to the outside world; the entity is your private truth; they drift on purpose, and the mapping is where you control the leak.

**Validate `process.env` at boot, with the same discipline.** Configuration is a boundary too. `process.env.CLEARINGHOUSE_API_KEY` is `string | undefined`, which means a missing key is a *type* the rest of your code has to handle — or, far better, a *failure at startup*:

```ts
const Env = z.object({
  DATABASE_URL: z.string().url(),
  CLEARINGHOUSE_API_KEY: z.string().min(1),
  PORT: z.coerce.number().int().default(3000),
}).parse(process.env);   // throws at boot if anything is missing/malformed
```

> 🏭 You want a missing `CLEARINGHOUSE_API_KEY` to crash the process *at deploy time*, loudly, before it takes traffic — not to surface as a cryptic `undefined` three weeks later on a patient's first claim submission. Parsing env at boot turns a latent runtime landmine into a fast, obvious, fail-at-startup error, which is exactly the kind of failure on-call engineers can fix at 2 p.m. instead of 2 a.m.

**Concurrency operations, both runtimes.** On Node: size `UV_THREADPOOL_SIZE` up for crypto/fs-heavy services (so an auth storm doesn't exhaust the default 4 and stall unrelated I/O — the §4 gotcha); offload CPU-bound work (report-PDF rendering, document OCR, heavy parse) onto worker threads or a separate service; and *never* put `bcrypt` rounds, multi-megabyte `JSON.parse`, big regexes, or synchronous compression on the request path. On the JVM: size connector thread pools to *downstream* capacity, not optimistically high — a 500-thread pool where every thread blocks on a slow database doesn't give you more throughput, it gives you a thread-starvation outage with 500 threads all stuck waiting and new requests queued behind them.

**Observability is different for each model, and tutorials skip both signals.** For Node, the leading indicator is **event-loop lag/utilization** — `perf_hooks.monitorEventLoopDelay()` as a histogram. Rising loop lag means *you are blocking the loop*, and it climbs *before* latency and CPU alarms fire, which makes it your earliest warning. For the JVM, watch **thread-pool saturation** (active vs. max threads, queue depth) and **GC pause histograms**. In both cases the signal you actually want is "are we about to fall off the cliff," and in both cases it's a metric the happy-path tutorial never mentions.

---

## 6. Common pitfalls

Each is **signature → fix**: the symptom you'll observe, then the principle that resolves it.

**Trusting `req.body as CreateClaimDto`.**
*Signature:* corrupt data surfaces deep in business logic with no error at the edge; the stack trace points three hops from the cause.
*Fix:* never assert the boundary type — *parse* it. Route `unknown` through a schema/pipe that returns the validated type, so the failure happens at the door where the trace is useful.

**`number` coercion of stringy JSON.**
*Signature:* `"150.00" * 2` produces `NaN`; charges are zero, `null`, or wildly off, and pass silently downstream into claims and reconciliation.
*Fix:* coerce-and-validate in the parser — `z.coerce.number().int().positive()` turns the string into a number *and then checks it*, rejecting real garbage instead of producing `NaN`.

**Extra-field leak from structural typing (over-posting / mass assignment).**
*Signature:* a client sends `{ ..., "role": "admin" }` (or a forged `chargeAmountCents`); the field survives a structural type check, rides through an `Object.assign` or a careless ORM `save`, and escalates privilege or rewrites a charge.
*Fix:* whitelist and strip (or reject) unknown keys at the gate — `.strict()` in Zod, `whitelist`/`forbidNonWhitelisted` in NestJS. Never spread an unparsed body into a domain object.

**`any` infection.**
*Signature:* one `any` at a boundary silently disables type checking across an entire module; bugs the compiler should have caught ship freely.
*Fix:* use `unknown` plus narrowing at boundaries; lint-ban `any` so it can't enter without a reviewer's explicit blessing.

**Blocking the event loop.**
*Signature:* p99 latency spikes for *all* endpoints together (login slows when only the provider worklist is busy); event-loop lag climbs; one core pinned while others idle.
*Fix:* offload CPU work to a worker thread or separate service; stream and size-cap large bodies; never do synchronous crypto, giant parses, or tight loops on the request path.

**Threadpool exhaustion — the "Node isn't really single-threaded" gotcha.**
*Signature:* fast, in-memory endpoints stall during a password-hash storm, yet CPU isn't maxed — because the default 4 libuv threads are all busy hashing and unrelated fs/dns work is queued behind them.
*Fix:* raise `UV_THREADPOOL_SIZE`, rate-limit hashing endpoints, and/or move expensive crypto to a dedicated worker so it can't starve the shared pool.

**JVM thread-pool starvation / deadlock.**
*Signature:* all ~200 Tomcat threads blocked on one slow downstream (a sluggish clearinghouse or payer API); new requests queue and time out; the service is "up" but answers nothing.
*Fix:* bound the pool to downstream capacity, add timeouts and circuit breakers so a slow dependency fails fast, and consider virtual threads (Loom) so blocking no longer pins a platform thread.

**Unhandled `unknown` after `catch`.**
*Signature:* `catch (e) { log(e.message) }` crashes when something throws a string or a plain object instead of an `Error`.
*Fix:* in TypeScript a `catch` binding is `unknown` — narrow before use (`e instanceof Error ? e.message : String(e)`). A thrown value is just another untrusted input crossing a boundary.

---

## 7. Tradeoffs

Senior engineering is naming the spectrum and saying why you stand where you stand.

**Compile-time-only types ↔ runtime validation.**
Trusting the compiler at the boundary costs zero runtime cycles and gives zero runtime safety — the types are erased exactly where the data is hostile. Runtime validation costs CPU and code but is the only thing that's actually *there* when a request arrives. You lean all the way toward runtime validation at every external edge. You'd skip it only for *internal, fully-controlled* data paths where both producer and consumer are your own typed code with no untrusted hop between them — and even then, be honest about whether "fully controlled" is true.

**Schema-first (Zod) ↔ class-first (decorators).**
Schema-first gives you a single source of truth (the type is *inferred* from the schema, so they can't drift) and framework independence, which makes it ideal for shared contracts and libraries — a claim or eligibility schema several clinical services import. Class-first gives you decorator ergonomics and seamless integration with a DI framework's pipes and providers. Choose class-first when you're already living inside a heavy DI framework and want its conventions; choose schema-first for libraries, shared contracts, and anywhere inference purity and framework portability matter more than framework integration.

**Structural ↔ nominal typing.**
Structural typing is ergonomic and refactor-friendly — values flow without ceremony — but lets coincidentally-shaped objects through, which is a hazard for identifiers and validated values. Add branded/opaque types *surgically*, where confusion is genuinely dangerous (patient/encounter IDs, charge amounts, validated access tokens), not everywhere, or you'll drown ergonomics in ceremony for little gain.

**Event loop ↔ thread-per-request — the central decision.**
This is the one that actually changes architectures. The **event loop wins** for I/O-bound, high-concurrency workloads with many mostly-idle connections and low memory per connection — Pulsely's RPM vitals ingest, its critical-value alert fan-out, its API gateway. **Thread-per-request wins** for CPU-bound work, for code that's naturally blocking with no good async equivalent, and for teams who want straightforward sequential logic without thinking about a loop they mustn't block. You'd reverse toward threads the day CPU dominates your workload (Pulsely's report-PDF rendering and document-OCR paths are a far better fit for thread-per-request or a separate worker than for the loop) or when a critical library is blocking-only.

> 🚫 **A framing this book rejects.** "Node is just faster than Java" (or the reverse). Neither runtime is *faster*; they have *different failure modes under different workloads*. Node serves a thousand idle connections on tiny memory and falls off a cliff the moment you block the loop. The JVM blocks freely and isolates a slow request, then hits a wall at a few thousand platform threads and makes you reason about a memory model. "Faster" is the wrong axis. "Which failure can my workload and my team live with" is the right one.

**Virtual threads (Loom) as the tiebreaker.**
For a decade the strongest argument for Node over Java was "threads are expensive, so the event loop wins on concurrency." Loom *erodes that argument*: virtual threads make blocking cheap, so the JVM can now serve millions of concurrent in-flight requests in blocking style without paying for platform threads. The honest 2026 read: "use Node *because threads are expensive*" is materially weaker than it was in 2015. Node's remaining edges are *not* raw concurrency cost — they are the **data-race-free single-threaded mental model** (no locks, no memory model, in-process state is safe) and the **JavaScript/TypeScript ecosystem and shared-language full-stack story**. Choose Node for those reasons, knowing the concurrency-cost reason has aged.

**GC tuning surface.**
Node *hides* GC — fewer knobs, less to tune, and also less you can do when a pause hurts. The JVM *exposes* GC — more knobs, more power, more rope to hang yourself with. This is an operability tradeoff, not a quality one: Node trades control for simplicity, the JVM trades simplicity for control. Pick based on whether your team wants to *operate* GC or *ignore* it.

---

## 8. Security & scale notes

**The boundary is the attack surface.** Every class of input attack you'll meet enters at the same gate, which is why one strict parse neutralizes a whole family of them:

- **Mass assignment / over-posting** — extra fields (`role: "admin"`, `canViewAllPatients: true`, `chargeAmountCents: 1`) ride a structurally-valid body into a domain object and escalate privilege or rewrite a charge. In a HIPAA system, a client that can grant itself broader chart access this way is a *reportable breach*, not just a bug. Defeated by allowlist parsing (`.strict()` / `forbidNonWhitelisted`) that strips or rejects unknown keys.
- **Type confusion** — an array where an object was expected, an object where a string was expected, can bypass logic that branches on shape. Defeated by a schema that checks the *actual* runtime type.
- **Prototype pollution** — untrusted JSON with a `__proto__` or `constructor.prototype` key, merged carelessly, mutates `Object.prototype` for the whole process. Defeated by parsing into a known schema and never deep-merging raw input.
- **Unbounded inputs** — a 500 MB body, a million-element array, a megabyte string blow up memory or stall the loop. Defeated by max-size/length limits in the schema and at the HTTP layer.

One strict, allowlist schema at the edge closes all four at a single gate. That's the security payoff of parse-don't-validate stated plainly: you're not adding four defenses, you're adding one gate that happens to defeat four attacks.

> 🔑 **Validation is a DoS control, not just a correctness control.** Enforce max body size, array length, and string length *before* any expensive work touches the input — because on a single-threaded runtime, an unbounded input is uniquely lethal. A catastrophic-backtracking regex (ReDoS) or a multi-megabyte `JSON.parse` on attacker-controlled data is a **kill shot**: one request freezes the loop for *every* tenant on that process — every clinic, every provider, every patient portal session — not just the attacker. ReDoS is brutal everywhere, but on the event loop it's a whole-process outage from a single crafted string. Bound the input *before* you compute on it.

**Behavior under load is correlated in Node, isolated-then-walled in the JVM.** Node stays graceful right up until you block the loop, and then degrades *catastrophically and correlatedly* — every request slows together, and event-loop lag is the leading indicator that you're about to. The survival kit is backpressure, body-size caps, and offloading CPU work off the loop. The JVM degrades *differently*: by thread-pool saturation and request queueing, so a slow request tends to be isolated per-thread — until you exhaust the pool, hit the platform-thread memory ceiling, or eat a GC pause (the JVM's own correlated-latency event). Virtual threads raise the saturation ceiling dramatically. The shared lesson: know your runtime's *cliff*, and watch the metric that precedes it (loop lag for Node; pool saturation and GC pauses for the JVM).

> 📎 **Borrowed on credit: tail latency & saturation mechanics.** The deeper treatment of *how* a saturated stage propagates latency upstream, why p99 cliffs rather than slopes, and how to engineer for the tail belongs to [Chapter 30](../part-5-distributed-and-scale/ch30-performance-engineering-and-tail-latency.md), and reliability patterns (timeouts, circuit breakers, bulkheads) to [Chapter 33](../part-6-security-reliability-observability/ch33-reliability-engineering.md). Here we only locate the cliff and name the leading indicator per runtime.

**Scale planning differs by model.** Node capacity is "requests per loop-second per core," and you scale by adding *processes/containers*, not threads — one loop uses one core, and loop lag is your earliest saturation signal. The JVM scales within a process by adding threads (cheaply, with virtual threads; expensively, with platform ones) and across processes like anything else. In both, the boundary discipline above is also a scale lever: rejecting oversized input early means you never spend the CPU to process it, which protects capacity as much as it protects correctness.

> 📎 **Borrowed on credit: containers & process-per-core deployment.** *How* you actually run N Node processes across cores and pods — the 12-factor config discipline, one-process-per-container, horizontal replicas — is owned by [Chapter 36](../part-7-delivery/ch36-containers-and-12-factor.md). We assert the shape ("add processes, not threads") and defer the deployment mechanics.

**Secrets and config are boundaries too.** `process.env` is untrusted, untyped input — `string | undefined` is the type system telling you it doesn't trust the environment either. Validate env with the same parse-don't-validate discipline (§5) so a missing or malformed secret — a clearinghouse key, a database URL — fails at boot, not at the first claim. Treating config as a boundary, not a given, is the difference between a deploy-time error and a production incident.

---

## 9. Interview lens & exercises

### Interview questions

Backend interviews probe whether you *reason* about systems or merely *recite* them. These five separate the levels by the quality of the narration.

**"TypeScript types are erased at runtime — so how do you stop a malformed request body from corrupting your system?"**
- *Junior answer:* "TypeScript checks it." (The fatal tell — doesn't know erasure exists, so doesn't know there's a problem.)
- *Senior answer:* names the compile-time/runtime gap explicitly ("types are erased by `tsc`; there's nothing at runtime to check the bytes"), describes a parse-at-the-edge gate that turns `unknown` into a domain type, and notes that deriving the static type from the schema keeps the two in sync so they can't drift.

**"Why can one slow endpoint take down every endpoint in a Node service but not in a Spring service?"**
- *Junior:* "Node is slow," or can't connect it to the loop.
- *Senior:* single event-loop thread plus run-to-completion means a blocking/CPU operation on one handler freezes *all* handlers, because they share the thread; thread-per-request isolates a slow request onto its own thread, so others keep running — *with the caveat* that Node's libuv pool can still exhaust (the bcrypt-storm gotcha), and the JVM can still saturate its pool or eat a GC pause.

**"`unknown` vs `any` — when and why?"**
- *Junior:* "they're basically the same."
- *Senior:* `unknown` forces narrowing before use (the safe boundary type that marches you to a gate); `any` disables checking and *infects* everything it touches. Ties it to boundary discipline: untrusted input enters as `unknown`, never `any`.

**"Do virtual threads (Loom) make Node's event loop obsolete?"**
- *Junior:* a flat yes or no with no tradeoff.
- *Senior:* explains that Loom makes blocking *cheap* (virtual threads unmount their carrier on a blocking call, like an `await` yields the loop), which *narrows* Node's historical concurrency-cost advantage — then argues the edges that remain are the data-race-free single-threaded mental model and the JS ecosystem, *not* raw concurrency cost, and that CPU-bound work still argues against the loop in either runtime.

**"Structural typing just let an object with `role: "admin"` through — how did that happen and how do you prevent it?"**
- *Junior:* blames the compiler.
- *Senior:* structural compatibility (extra fields still satisfy the shape) plus erasure (no runtime check) plus no allowlist means the field rides straight through; the fix is a strict parse that strips or rejects unknown keys (`.strict()` / `whitelist` + `forbidNonWhitelisted`), and never spreading raw input into a domain object.

### Exercises & the Pulsely increment

Do these with a real keyboard, not in your head. The goal is reflex, not recall.

1. **Pulsely DTOs + parse-don't-validate.** Define request *and* response DTOs for `POST /encounters` and `POST /claims`, separate from your domain entities. Build a runtime validation layer that returns a `ValidatedClaim` (a branded domain type) from `unknown`. Then *prove the gate works two ways*: write a downstream function that **compiles only because** it receives the parsed type (give it `ValidatedClaim`, watch it reject a raw `unknown`), and write tests that **reject the `"150.00"` stringy-charge case** (via `z.coerce.number()`) and the **extra-`role`-field case** (via `.strict()`). If both bad inputs fail *at the gate* with a useful error, you've closed §1's incident.

2. **Boundary audit.** Grep the Pulsely codebase for every `as`, `any`, and `!`:
   ```bash
   grep -rnE '\bas\b|\bany\b|!\.' src/ --include='*.ts'
   ```
   Classify each hit as *justified* (inside a parse gate, right after a runtime check earned it) or an *unaudited trust assertion* (at the perimeter, asserting type onto unchecked bytes). Eliminate every boundary one. The count of remaining assertions *is* your boundary risk surface — track it like a metric.

3. **Thread-per-request sketch + benchmark thought-experiment.** Rewrite the `POST /encounters` handler as a Java/Spring controller with a blocking JDBC call (the §4 dual-code as your starting point). Then write a one-page comparison: how each model behaves at **1, 100, and 10,000** concurrent in-flight requests; *where each falls over* (Node: a blocked loop or exhausted libuv pool; JVM: an exhausted thread pool or platform-thread memory ceiling); and which you'd pick for **Pulsely's RPM vitals ingest** (I/O-bound, high-concurrency → event loop) versus its **report-PDF rendering path** (CPU-bound → threads or a separate worker). Add a sentence on how virtual threads change the 10,000-connection row.

4. **Block-the-loop demo, then ADR-009.** Add a synchronous CPU loop (or an unbounded backtracking regex on a request field) to one Pulsely endpoint. Drive concurrent traffic and *observe the correlated spike*: `monitorEventLoopDelay` p99 climbing and latency on *unrelated* endpoints (login, `/healthz`) rising in lockstep — the single-thread blast radius, felt. Then fix it by offloading to a worker (or rejecting oversized input at the gate). Finally, write **ADR-009 — "Why we type the API boundary (and validate at runtime, not just compile time)"**, using what you just measured as the evidence.

> 🏭 **ADR-009 — Why we type the API boundary (and validate at runtime, not just compile time).** *Context:* TypeScript types are erased before runtime; the `"150.00"` incident created `NaN` charge totals that bypassed claim checks, and an unbounded regex froze the whole loop. The boundary is both a correctness surface and a single-threaded DoS surface — and, under HIPAA, a PHI-disclosure surface. *Decision:* every external edge (HTTP body, query, headers, env, third-party responses like eligibility 271 and lab callbacks) passes through a single schema-derived parse gate that turns `unknown` into a domain type; the static type is *inferred from the schema* so the two cannot drift; unknown keys are rejected; input size/length is bounded *before* any compute; and `as`/`any` at the perimeter are lint-banned. *Consequences:* malformed input fails at the door with a useful trace, not three hops downstream; over-posting, type confusion, prototype pollution, and unbounded-input DoS are closed at one gate; the cost is a runtime validation hop per request and the discipline of keeping DTOs separate from entities. *Rejected:* "trust the compiler at the boundary" (zero runtime safety where the data is hostile); ad-hoc per-field validation scattered through handlers (drifts from the type, re-validates downstream, leaks). *Revisit if:* a fully-internal, fully-typed service-to-service path with no untrusted hop wants to skip the gate for latency — measure first.

### Diagrams to draw

Draw all four from memory; if you can't, reread the section in parentheses.

1. **Trust-perimeter diagram** (§2): untrusted edges → parse gates (`unknown` → domain type) → trusted core, with `as`/`any` marked as holes punched in the perimeter.
2. **Compile-time vs runtime type lifecycle** (§4): `.ts` (types present) → `tsc` erasure → `.js` (no types) → runtime validator re-asserting shape, with a single-source schema feeding *both* the inferred static type and the runtime check.
3. **Event loop vs thread-per-request, side by side** (§4): Node's single loop thread + libuv phases + the hidden 4-thread pool, against Tomcat's ~200-thread pool — overlaid with how a blocking call propagates in each (freezes everyone vs. parks one).
4. **Concurrency cost ladder** (§7): platform threads (~1 MB, thousands) → virtual threads / Loom (cheap, millions) → event-loop callbacks (one thread, many connections) — annotated with where each wins for Pulsely's RPM ingest (I/O-bound) versus its report-PDF rendering (CPU-bound) workload.

---

## Key takeaways

- A type asserted at a boundary is a **claim, not a fact** — TypeScript's types are erased before runtime, so `as CreateClaim` checks nothing about the bytes on the wire. The twin of the earlier "the client lies": *the boundary lies too.*
- **Parse, don't validate.** Turn `unknown` into a domain type at one gate at every external edge; below the gate, code trusts types freely. Keep the static type and the runtime check from drifting by *inferring* the type from the schema.
- The boundary is the **attack surface**: one strict, allowlist parse defeats over-posting, type confusion, prototype pollution, and unbounded-input DoS at a single gate. Validation is a DoS control, not just a correctness control — uniquely so on a single-threaded runtime, and under HIPAA a PHI-disclosure control too.
- **Two boundaries, one idea:** the trust boundary guards your *data*; the blocking boundary guards your *thread*. On Node both are tied together by the event loop, where one unbounded input can corrupt a value *and* freeze the loop.
- **Event loop vs thread-per-request** is a real tradeoff, not a ranking. The loop wins for I/O-bound, high-concurrency, low-memory-per-connection work and fails catastrophically when you block it; thread-per-request isolates slow requests but caps you at the cost of real threads. Neither is "faster."
- **Project Loom** (virtual threads) makes JVM blocking cheap and erodes Node's historical concurrency-cost advantage. In 2026, choose Node for the **data-race-free mental model** and the **JS ecosystem**, not for raw concurrency cost.
- A **GC pause** on Node's single thread is a latency spike *for every request at once*; reducing per-request allocation is a scale lever. The JVM hides less of GC and gives you more knobs — control vs. simplicity.

---

← Previous: [Ch 8 — Node Deeper](ch08-node-deeper-streams-memory-workers.md) · Up: [Part II overview](README.md) · [Master TOC](../intro.md) · Next: [Ch 10 — APIs as Contracts](../part-3-apis-as-contracts/ch10-apis-as-contracts-rest.md) →
