/**
 * Plain facts about how functions use shared state: which receiver fields and
 * locks a method touches, what its goroutines run, and the map writes it makes.
 * A language reader produces them (today Go's); the judgments in
 * src/core/concurrency.ts read only these.
 */

/** A write to a receiver map field, with whether a receiver mutex was held at it. */
export interface MapWrite {
  field: string;
  line: number;
  /** A receiver mutex was locked, and not yet released, at the write. */
  locked: boolean;
}

/** What one concurrent launch (Go: a `go` statement) runs: the map writes in
 *  its literal and the receiver methods it calls. */
export interface ConcurrentRun {
  line: number;
  writes: MapWrite[];
  calls: string[];
}

/** How a method uses its receiver. */
export interface ReceiverAccess {
  /** The receiver's name and base type, or null for a function or an unnamed receiver. */
  receiver: { name: string; type: string } | null;
  /** Fields of the receiver read or written (`s.m`), excluding method calls. */
  fields: string[];
  /** Receiver fields locked (`s.mu.Lock()` → `mu`). */
  locks: string[];
  /** Receiver fields unlocked, deferred or not. */
  unlocks: string[];
  /** Methods called on the receiver (`s.helper()` → `helper`). */
  selfCalls: string[];
  /** Writes to receiver map fields outside any concurrent launch, with the lock state at each. */
  mapWrites: MapWrite[];
  /** What each concurrent launch in the body runs. */
  goroutines: ConcurrentRun[];
}

/**
 * One Go function's goroutine-synchronization signal, as the
 * `concurrency-primitives` producer projects it (§9). The serializable
 * projection of the Go binary's `analyzeConcurrency` — whether the body has a
 * `go` statement and whether it carries any synchronization signal (a
 * sync.Add/Done/Wait/Lock/Unlock/RLock/RUnlock selector call, or a channel
 * send/receive), plus the goroutine literals' unordered writes to captured
 * variables, which are the `concurrency` rule's verdict. `line` is the `func` keyword's 1-based line; test functions are
 * excluded.
 */
export type ConcurrencyPrimitivesFact = {
  file: string;
  name: string;
  line: number;
  /** A `go` statement anywhere in the body. */
  hasGo: boolean;
  /** Any sync primitive or channel send/receive in the body. */
  hasSync: boolean;
  /** Writes a goroutine literal makes to a captured variable with nothing
   *  ordering them (see `languages/go/goroutineRaces.ts`); the `concurrency` verdict. */
  races: { name: string; line: number }[];
  /** How a method uses its receiver (fields touched, receiver mutexes locked
   *  and unlocked, receiver methods called); the empty summary for a function.
   *  The guarded-by check reads it across a type's methods. */
  access: ReceiverAccess;
  /** The scope a receiver type's methods share (Go: the package directory). */
  scope: string;
};

/**
 * One Go function's channel-operation counts, as the `channel-operations`
 * producer projects it (§9). The serializable projection of the Go binary's
 * `deadlockChannel` inputs — the unbuffered-channel names (`make(chan T)` with
 * one argument) and the send/receive counts per bare-identifier channel name,
 * plus the `go`-statement signal that clears the verdict. The
 * `channel-deadlock` rule re-applies the `hasGo → ""`, `ops[name] >= 2` verdict
 * over plain data. `line` is the `func` keyword's 1-based line; test functions
 * are excluded.
 */
export type ChannelOperationsFact = {
  file: string;
  name: string;
  line: number;
  /** A `go` statement anywhere in the body (makes the deadlock unprovable). */
  hasGo: boolean;
  /** Channel names assigned `make(chan T)` (unbuffered). */
  unbuffered: string[];
  /** Send/receive counts per bare-identifier channel name. */
  ops: Record<string, number>;
};
