import {
  ACCESS_CHANGED,
  HIDDEN_VIEW,
  MapView,
  OverlayTx,
  Rejection,
  mutationCtx,
  recKey,
  type MutationRegistry,
  type Projector,
  type ReadView,
  type Rec,
  type RecRef,
  type ServerMessage,
  type Viewer,
  type WireMutation,
} from '@sync/core';
import { CommitUnknownError, StorageConflictError, type ActivityStorage, type LogEntry } from './storage';

/** The client id the server's own changes are logged under. */
const SYSTEM_CLIENT = 'system';
export const INTEGRATION_CLIENT_PREFIX = 'integration:';

/** How far in the future a mutation's `at` may be, to absorb client clock error. */
const MAX_FUTURE_AT_MS = 2 * 60_000;

export interface ActorConn {
  readonly id: string;
  readonly clientId: string;
  readonly viewer: Viewer;
  send(msg: ServerMessage): void;
  /** Ends the connection; the client reconnects and resubscribes. */
  close(code: number, reason: string): void;
}

/** A change as committed, and who made it (as connected: the activity may make them someone else there). */
export interface CommittedChange {
  entry: LogEntry;
  viewer: Viewer;
}

export interface ActorDeps {
  storage: ActivityStorage;
  registry: MutationRegistry;
  projector: Projector;
  now(): number;
  /**
   * After each commit, with a live view of the activity's records (read it later, e.g. after a
   * debounce, to see the latest state) and the changes that applied. Used for summaries and the log.
   */
  onCommit?(activityId: string, view: ReadView, changes: CommittedChange[]): void;
}

interface Subscription {
  conn: ActorConn;
  viewKey: string;
  /** Version this connection's client is at, as far as we've told it. */
  sentVersion: number;
  sentMutationId: number;
}

/** The actor was unloaded for being idle; the hub retries on a freshly loaded one. */
export class ActorUnloadedError extends Error {
  constructor(activityId: string) {
    super(`${activityId} was unloaded`);
  }
}

/** What an activity holds for one viewer, read once without subscribing. */
export interface ActivityRead {
  version: number;
  view: string;
  records: Rec[];
}

export interface IntegrationChange {
  viewer: Viewer;
  requestId: string;
  fingerprint: string;
  expectedVersion?: number;
  create?: boolean;
  prepare(view: ReadView, now: number): { name: string; args: unknown } | { name: string; args: unknown }[];
}

export type IntegrationResult = { version: number } | { reason: string; message: string };

type Refusal = { reason: string; message: string };
type Applied = { writes: Map<string, Rec> } | Refusal;

interface PushOptions {
  /** From the server itself or the API, which needn't be subscribed. */
  system?: boolean;
  /** All of the changes or none; `receipt` is logged with them, to recognize the request if it's sent again. */
  atomic?: { receipt: string };
}

/**
 * Owns one activity in memory and applies its mutations one at a time. Only one actor may own
 * an activity at a time (a single process for now; a lease when there are several).
 */
export class ActivityActor {
  private readonly records = new Map<string, Rec>();
  /** Live: reads the records as they are when read. */
  private readonly view: ReadView = new MapView(this.records);
  private version = 0;
  private readonly lastMutationIds = new Map<string, number>();
  private readonly subs = new Map<string, Subscription>();
  private queue: Promise<unknown> = Promise.resolve();
  /** Set when storage may hold something newer than this does; the hub then loads a fresh actor. */
  stale = false;
  /** Set once the hub unloads it for being idle; nothing more runs on it. */
  unloaded = false;
  /** When it last did anything, for idle unloading. */
  private lastUsed: number;

  private constructor(
    readonly activityId: string,
    private readonly deps: ActorDeps,
  ) {
    this.lastUsed = deps.now();
  }

  static async load(activityId: string, deps: ActorDeps): Promise<ActivityActor> {
    const actor = new ActivityActor(activityId, deps);
    const stored = await deps.storage.load(activityId);
    if (stored) {
      actor.version = stored.version;
      for (const r of stored.records) actor.records.set(recKey(r), r);
      for (const [clientId, id] of Object.entries(stored.lastMutationIds)) actor.lastMutationIds.set(clientId, id);
    }
    return actor;
  }

  get currentVersion(): number {
    return this.version;
  }

  get subscriberCount(): number {
    return this.subs.size;
  }

  /** `view`: the view key the client's copy is in, when it has one; a different one starts it over. */
  subscribe(conn: ActorConn, since: number, view?: string): Promise<void> {
    return this.serial(() => this.doSubscribe(conn, since, view));
  }

  unsubscribe(connId: string): void {
    if (this.subs.delete(connId)) this.lastUsed = this.deps.now();
  }

  push(conn: ActorConn, mutations: WireMutation[]): Promise<void> {
    return this.serial(async () => void (await this.doPush(conn, mutations)));
  }

  /** The activity as `viewer` sees it, once: what a subscription starts with, without the subscription. */
  read(viewer: Viewer): Promise<ActivityRead> {
    return this.current(() => {
      const viewKey = this.deps.projector.viewKey(this.deps.projector.viewerIn?.(viewer, this.view, this.activityId) ?? viewer);
      return { version: this.version, view: viewKey, records: this.projectedRecords(viewKey) };
    });
  }

  /**
   * Unloads it if no one is subscribed and it's done nothing since `idleSince`; true if it did. In the
   * queue, so it can't unload between something being queued and running: that throws
   * ActorUnloadedError instead, for the hub to retry.
   */
  unloadIfIdle(idleSince: number): Promise<boolean> {
    const next = this.queue.then(() => {
      if (this.unloaded || this.stale || this.subs.size > 0 || this.lastUsed > idleSince) return false;
      this.unloaded = true;
      return true;
    });
    this.queue = next;
    return next;
  }

  /**
   * Applies changes the server makes itself (summaries, member info, cross-activity sign-outs) as
   * `viewer`, through the same rules and log as a client's. Ids continue the 'system' client's sequence.
   */
  pushAsSystem(viewer: Viewer, changes: { name: string; v?: number; args: unknown }[]): Promise<void> {
    return this.current(async () => {
      let id = this.lastMutationIds.get(SYSTEM_CLIENT) ?? 0;
      const now = this.deps.now();
      const mutations: WireMutation[] = changes.map((c) => ({ id: ++id, name: c.name, v: c.v ?? this.deps.registry.latest(c.name)?.version ?? 1, args: c.args, clientTime: now }));
      const conn: ActorConn = { id: SYSTEM_CLIENT, clientId: SYSTEM_CLIENT, viewer, send: (m) => m.t === 'reject' && console.warn(`sync: system change refused on ${this.activityId}: ${m.message}`), close: () => {} };
      await this.doPush(conn, mutations, { system: true });
    });
  }

  /** Applies an API request's changes as `viewer`: all or none, and once however often `requestId` is sent. */
  submitIntegration(change: IntegrationChange): Promise<IntegrationResult> {
    return this.current(async () => {
      const { viewer, requestId, fingerprint, expectedVersion } = change;
      const effective = this.deps.projector.viewerIn?.(viewer, this.view, this.activityId) ?? viewer;
      if ((!this.version && !change.create) || this.deps.projector.viewKey(effective) === HIDDEN_VIEW) return { reason: 'not_found', message: "That activity isn't here" };
      const clientId = INTEGRATION_CLIENT_PREFIX + requestId;
      const replay = async (): Promise<IntegrationResult | undefined> => {
        const receipt = await this.deps.storage.lastEntry(this.activityId, clientId);
        if (!receipt) return undefined;
        return receipt.requestFingerprint !== fingerprint
          ? { reason: 'idempotency_conflict', message: 'That request key was used with different input' }
          : { version: receipt.version };
      };
      const committed = await replay();
      if (committed) return committed;
      if (expectedVersion !== undefined && this.version !== expectedVersion) return { reason: 'stale_version', message: 'Read the activity before retrying' };
      const now = this.deps.now();
      let prepared: ReturnType<IntegrationChange['prepare']>;
      try {
        prepared = change.prepare(this.view, now);
      } catch (err) {
        if (!(err instanceof Rejection)) throw err;
        return { reason: err.code, message: err.message };
      }
      const conn: ActorConn = { id: clientId, clientId, viewer, send: () => {}, close: () => {} };
      try {
        const operations = Array.isArray(prepared) ? prepared : [prepared];
        const refused = await this.doPush(conn, operations.map(({ name, args }, index) => ({
          id: index + 1, name, args, v: this.deps.registry.latest(name)?.version ?? 1, clientTime: now,
        })), { system: true, atomic: { receipt: fingerprint } });
        return refused ?? { version: this.version };
      } catch (err) {
        if (!(err instanceof StorageConflictError)) throw err;
        return (await replay()) ?? { reason: 'stale_version', message: 'Read the activity before retrying' };
      }
    });
  }

  /** Every visible record as a view sees it; for catch-up, tests and the dev dashboard. */
  projectedRecords(viewKey: string): Rec[] {
    const out: Rec[] = [];
    for (const r of this.records.values()) {
      if (r.deleted) continue;
      const p = this.deps.projector.project(viewKey, r);
      if (p) out.push(p);
    }
    return out;
  }

  /**
   * Our in-memory state is behind storage. Disconnect every subscriber: their clients reconnect,
   * resubscribe to a freshly loaded actor and resend anything unconfirmed.
   */
  private retire(): void {
    this.stale = true;
    for (const sub of this.subs.values()) sub.conn.close(1012, 'activity reloaded');
    this.subs.clear();
  }

  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.queue.then(() => {
      if (this.unloaded) throw new ActorUnloadedError(this.activityId);
      this.lastUsed = this.deps.now();
      return fn();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** `serial`, for callers the hub retries on a fresh actor: what was queued when this one was retired runs there. */
  private current<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.serial(() => {
      if (this.stale) throw new ActorUnloadedError(this.activityId);
      return fn();
    });
  }

  /** Who the connection is here, given the records as they are in `view` (e.g. an activity's kind). */
  private viewerOf(conn: ActorConn, view: ReadView = this.view): Viewer {
    return this.deps.projector.viewerIn?.(conn.viewer, view, this.activityId) ?? conn.viewer;
  }

  private viewKeyOf(conn: ActorConn): string {
    return this.deps.projector.viewKey(this.viewerOf(conn));
  }

  private doSubscribe(conn: ActorConn, since: number, view?: string): void {
    if (this.stale) return conn.close(1012, 'activity reloaded');
    const viewKey = this.viewKeyOf(conn);
    const lastMutationId = this.lastMutationIds.get(conn.clientId) ?? 0;
    if (since === 0 || since > this.version || (view !== undefined && view !== viewKey)) {
      // A client ahead of us means the server lost data; start it over.
      conn.send({ t: 'reset', activityId: this.activityId, view: viewKey, to: this.version, records: this.projectedRecords(viewKey), lastMutationId });
    } else {
      const changed = [...this.records.values()].filter((r) => r.version > since);
      const { upserts, deletes } = this.diff(viewKey, changed);
      conn.send({ t: 'update', activityId: this.activityId, view: viewKey, from: since, to: this.version, upserts, deletes, lastMutationId });
    }
    this.subs.set(conn.id, { conn, viewKey, sentVersion: this.version, sentMutationId: lastMutationId });
  }

  private async doPush(conn: ActorConn, mutations: WireMutation[], { system = false, atomic }: PushOptions = {}): Promise<Refusal | undefined> {
    if (this.stale) {
      conn.close(1012, 'activity reloaded');
      return;
    }
    if (!system && !this.subs.has(conn.id)) {
      conn.send({ t: 'error', code: 'not_subscribed', message: `Subscribe to ${this.activityId} before pushing` });
      return;
    }
    const receivedAt = this.deps.now();
    const batch = new OverlayTx(new MapView(this.records));
    let version = this.version;
    let lastId = this.lastMutationIds.get(conn.clientId) ?? 0;
    const log: LogEntry[] = [];
    const rejects: ServerMessage[] = [];

    for (const m of mutations) {
      if (m.id <= lastId) continue; // already applied or rejected; resent after a reconnect
      lastId = m.id;
      const entry = {
        activityId: this.activityId,
        mutationId: m.id,
        clientId: conn.clientId,
        userId: conn.viewer.userId,
        name: m.name,
        v: m.v,
        args: m.args,
        clientTime: m.clientTime,
        receivedAt,
      };
      const result = this.applyOne(batch, conn, m, receivedAt);
      if ('reason' in result) {
        if (atomic) return result;
        log.push({ ...entry, version, outcome: 'rejected', reason: result.reason, effects: [] });
        rejects.push({ t: 'reject', activityId: this.activityId, mutationId: m.id, reason: result.reason, message: result.message });
        continue;
      }
      version += 1;
      const effects: LogEntry['effects'] = [];
      for (const [key, r] of result.writes) {
        const stamped = { ...r, version };
        effects.push({ type: r.type, id: r.id, before: batch.get(r.type, r.id), after: r.deleted ? undefined : stamped });
        batch.writes.set(key, stamped);
      }
      const at = (m.args as { at?: unknown } | null)?.at;
      log.push({ ...entry, version, at: typeof at === 'number' ? at : undefined, outcome: 'applied', effects, ...(atomic && { requestFingerprint: atomic.receipt }) });
    }
    if (log.length === 0) return;
    // An activity that doesn't exist (nothing has applied to it) stays that way until a change does
    // (createActivity): rejections alone write nothing, so opening or pushing to an unknown id doesn't
    // create it.
    if (this.version === 0 && version === 0) {
      for (const r of rejects) conn.send(r);
      return;
    }

    const changed = [...batch.writes.values()];
    try {
      await this.deps.storage.commit(this.activityId, { fromVersion: this.version, version, records: changed, lastMutationIds: atomic ? {} : { [conn.clientId]: lastId }, log });
    } catch (err) {
      // Another process wrote it, or this may have been written without our hearing: load it afresh.
      if (err instanceof StorageConflictError || err instanceof CommitUnknownError) this.retire();
      throw err;
    }

    for (const r of changed) this.records.set(recKey(r), r);
    this.version = version;
    if (!atomic) this.lastMutationIds.set(conn.clientId, lastId);
    for (const r of rejects) conn.send(r);
    this.fanOut(changed);
    if (changed.length) this.deps.onCommit?.(this.activityId, this.view, log.filter((e) => e.outcome === 'applied').map((entry) => ({ entry, viewer: conn.viewer })));
  }

  private applyOne(batch: OverlayTx, conn: ActorConn, m: WireMutation, receivedAt: number): Applied {
    const reject = (reason: string, message: string): Applied => ({ reason, message });
    const def = this.deps.registry.get(m.name, m.v);
    if (!def) return reject('unknown_mutation', `Unknown change type ${m.name}@${m.v}`);
    // Who they are as of the changes before this one in the batch.
    const viewer = this.viewerOf(conn, batch);
    if (this.deps.projector.viewKey(viewer) === HIDDEN_VIEW) return reject('not_found', "That activity isn't here");
    if (def.allow && !def.allow(viewer)) return reject('forbidden', 'Your role cannot make this change');
    const parsed = def.args.safeParse(m.args);
    if (!parsed.success) return reject('bad_args', issueText(parsed.error) ?? 'Invalid change');
    if (def.timed) {
      const at = (parsed.data as { at?: unknown }).at;
      if (typeof at !== 'number') return reject('bad_args', 'Missing time');
      if (at > receivedAt + MAX_FUTURE_AT_MS) return reject('at_in_future', 'That time is in the future');
    }
    const tx = new OverlayTx(batch);
    try {
      def.run(tx, parsed.data, mutationCtx(viewer, conn.clientId, m.id, 'server'));
    } catch (err) {
      if (err instanceof Rejection) return reject(err.code, err.message);
      console.error(`sync: ${m.name} failed on the server`, err);
      return reject('internal', 'The server could not apply this change');
    }
    return { writes: tx.writes };
  }

  /**
   * Projects the changes once per view key, then sends each subscriber what it hasn't seen. Someone
   * the changes made someone else here (an activity's kind changed) is disconnected, as for a change
   * to their grants: their client reconnects, and gets the activity afresh in their new view.
   */
  private fanOut(changed: Rec[]): void {
    const byView = new Map<string, Subscription[]>();
    for (const sub of this.subs.values()) {
      const viewKey = this.viewKeyOf(sub.conn);
      if (viewKey !== sub.viewKey) {
        this.subs.delete(sub.conn.id);
        sub.conn.close(ACCESS_CHANGED, 'access changed');
        continue;
      }
      const group = byView.get(sub.viewKey) ?? [];
      group.push(sub);
      byView.set(sub.viewKey, group);
    }
    for (const [viewKey, subs] of byView) {
      const { upserts, deletes } = this.diff(viewKey, changed);
      for (const sub of subs) {
        const lastMutationId = this.lastMutationIds.get(sub.conn.clientId) ?? 0;
        if (upserts.length === 0 && deletes.length === 0 && lastMutationId === sub.sentMutationId) continue;
        sub.conn.send({ t: 'update', activityId: this.activityId, view: viewKey, from: sub.sentVersion, to: this.version, upserts, deletes, lastMutationId });
        sub.sentVersion = this.version;
        sub.sentMutationId = lastMutationId;
      }
    }
  }

  /** Visible records become upserts; deleted or invisible ones become deletes (ids are random, so these reveal little). */
  private diff(viewKey: string, records: Rec[]): { upserts: Rec[]; deletes: RecRef[] } {
    const upserts: Rec[] = [];
    const deletes: RecRef[] = [];
    for (const r of records) {
      const p = r.deleted ? null : this.deps.projector.project(viewKey, r);
      if (p) upserts.push(p);
      else deletes.push({ type: r.type, id: r.id });
    }
    return { upserts, deletes };
  }
}

/** The first problem with a change's arguments, and which one it's with. */
function issueText(error: { issues: { path: PropertyKey[]; message: string }[] }): string | undefined {
  const issue = error.issues[0];
  return issue && [issue.path.join('.'), issue.message].filter(Boolean).join(': ');
}
