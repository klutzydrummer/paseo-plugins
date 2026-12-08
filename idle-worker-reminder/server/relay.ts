import {
  RELAY_BG_LIMIT_MS, RELAY_BG_POLL_MS, RELAY_GRACE_MS, backgroundCountOf, decideRelay, formatRelay, relayKey, summarizeTurn,
  type RelayParent, type TimelineEntryLike,
} from "../shared/relay.ts";

// Final-reply relay wiring. All I/O is injected so tests drive it with fakes and fake timers.
// A child's completed turn arms one timer; a new turn, an archive or a close cancels it. When it fires, the child's
// timeline is read: if the child did not message its parent in that turn, its last reply goes to the parent (queued).

export interface RelayDeps {
  refetch: (id: string) => Promise<{ entries: TimelineEntryLike[] }>;
  listAgents: () => Promise<Array<{ agent: unknown }>>;
  send: (parent: string, text: string) => Promise<void>; // must queue behind a running parent turn
  isLimited?: (parent: string, entry: RelayParent) => boolean;
  /** Child's background-work count: from the list entry's agent snapshot when it carries one, else null (unknown). */
  backgroundCount?: (id: string, listed: unknown) => Promise<number | null>;
  graceMs?: number;
  bgPollMs?: number;
  bgLimitMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log?: (m: string) => void;
}

export interface RelayArm { id: string; parent: string | null; title: string | null; turnId: string | null }

const SEEN_MAX = 500;

export function createRelay(d: RelayDeps) {
  const grace = d.graceMs ?? RELAY_GRACE_MS;
  const bgPoll = d.bgPollMs ?? RELAY_BG_POLL_MS;
  const bgLimit = d.bgLimitMs ?? RELAY_BG_LIMIT_MS;
  const now = d.now ?? Date.now;
  const setT = d.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
  const clearT = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const timers = new Map<string, unknown>();
  const epoch = new Map<string, number>(); // bumped by every arm/cancel; a fire that finds a newer value is stale
  const turnStart = new Map<string, number>();
  const pingedAt = new Map<string, number>();
  const relayed = new Set<string>(); // `${child}:${key}`

  const bump = (id: string) => { const n = (epoch.get(id) ?? 0) + 1; epoch.set(id, n); return n; };
  const cancel = (id: string) => {
    bump(id);
    const t = timers.get(id);
    if (t !== undefined) clearT(t);
    timers.delete(id);
  };

  async function fire(a: RelayArm, my: number, endedAt: number): Promise<"sent" | string> {
    const stale = () => epoch.get(a.id) !== my;
    const parent = a.parent;
    if (!parent) return "no-parent";
    const [{ entries }, list] = await Promise.all([d.refetch(a.id), d.listAgents()]);
    if (stale()) return "stale";
    const summary = summarizeTurn(entries, a.turnId, parent);
    const k = relayKey(a.turnId, summary.messageId);
    const key = k === null ? null : `${a.id}:${k}`; // per child: turn ids are only unique within one
    const pe = list.find((e) => (e.agent as { id?: string })?.id === parent)?.agent as RelayParent | undefined;
    let bgCount: number | null = null;
    try {
      const listed = list.find((e) => (e.agent as { id?: string })?.id === a.id)?.agent;
      bgCount = d.backgroundCount ? await d.backgroundCount(a.id, listed) : backgroundCountOf(listed);
    } catch { bgCount = null; } // unknown => fail open
    if (stale()) return "stale";
    const ping = pingedAt.get(a.id);
    const dec = decideRelay({
      parent, parentEntry: pe, summary, key, already: relayed,
      filePingedThisTurn: ping !== undefined && ping >= (turnStart.get(a.id) ?? now() - 2 * grace),
      parentLimited: pe ? (d.isLimited?.(parent, pe) ?? false) : false,
      bgCount, sinceTurnEndMs: now() - endedAt, bgLimitMs: bgLimit,
    });
    if (!dec.send) return dec.reason === "bg" ? "skipped-bg" : dec.reason;
    const rk = key!;
    relayed.add(rk); // recorded first: a second idle of this turn must not double-send
    if (relayed.size > SEEN_MAX) relayed.delete(relayed.values().next().value as string);
    try {
      await d.send(parent, formatRelay(a.id, a.title, summary.text!, dec.stalled ? bgLimit : undefined));
    } catch (e) {
      relayed.delete(rk);
      d.log?.(`relay ${a.id.slice(0, 8)} send failed: ${(e as Error)?.message ?? e}`);
      return "send-failed";
    }
    return "sent";
  }

  return {
    /** Child turn ended (completed). Re-arms; the same turn ending twice yields one relay. */
    arm(a: RelayArm) {
      cancel(a.id);
      const my = bump(a.id);
      const endedAt = now();
      const schedule = (ms: number) => {
        const t = setT(() => {
          timers.delete(a.id);
          void fire(a, my, endedAt)
            .then((r) => {
              d.log?.(`relay ${a.id.slice(0, 8)} -> ${(a.parent ?? "-").slice(0, 8)}: ${r}`);
              // background work still running: keep the turn pending and poll again (a cancel/new turn bumps the epoch)
              if (r === "skipped-bg" && epoch.get(a.id) === my) schedule(bgPoll);
            })
            .catch((e) => d.log?.(`relay ${a.id.slice(0, 8)} failed: ${(e as Error)?.message ?? e}`));
        }, ms);
        timers.set(a.id, t);
      };
      schedule(grace);
    },
    /** Child started a new turn (cancels a pending relay) or went away. */
    turnStarted(id: string) { turnStart.set(id, now()); cancel(id); },
    cancel,
    /** A sandbox PING of this child was relayed to its parent. */
    pinged(id: string) { pingedAt.set(id, now()); },
    close() { for (const id of [...timers.keys()]) cancel(id); },
  };
}
