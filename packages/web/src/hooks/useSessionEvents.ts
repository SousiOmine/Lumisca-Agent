import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { connectEvents, type SessionSnapshot, sessionApi } from "../api.ts";
import {
  applyEvent,
  applySnapshot,
  prependOlderWindow,
  revisionGap,
  type SnapshotParts,
} from "../events.ts";
import { describeError, useT } from "../i18n.ts";
import { maybeNotifyAgentEnd, maybeNotifyQuestion } from "../notify.ts";
import { urlOf } from "../route.ts";
import { keysForPeer, tabKey } from "../tabs.ts";
import type { ClientEvent, SessionView, TodoPhase } from "../types.ts";
import { readOlderPage } from "./readOlderPage.ts";
import { startRevisionProbe } from "./useRevisionProbe.ts";
import { createStreamController } from "./useStreamController.ts";

/** Period between opportunistic state re-syncs while the WebSocket is
 * disconnected (see syncState). While the socket is up the events are the
 * live source; a tab returning to the foreground is the only other moment
 * a re-sync runs. */
const DISCONNECTED_SYNC_INTERVAL_MS = 10_000;

/** Fetch one session's panel snapshots — the parts of a view that are not in
 * the transcript snapshot: the sub-agent tasks and the background commands.
 * Each piece is fetched independently (one failing — a
 * deleted session, an unreachable peer — must not drop the others), and a
 * failed piece is absent rather than empty, so the caller keeps what it
 * shows. Panels only, so a caller that merges the result never touches the
 * transcript or the live state (see events.applySnapshot). Undefined when
 * every piece failed: there is nothing to apply. */
async function fetchPanels(id: string): Promise<SnapshotParts | undefined> {
  const session = sessionApi(id);
  const panels: SnapshotParts = {};
  let fetched = false;
  try {
    panels.tasks = (await session.getTasks()).tasks;
    fetched = true;
  } catch {
    // Server not reachable yet; keep the current tasks.
  }
  try {
    panels.backgrounds = (await session.getBackground()).backgrounds;
    fetched = true;
  } catch {
    // Server not reachable yet; keep the current backgrounds.
  }
  return fetched ? panels : undefined;
}

/** The display name of a session this page has no tab for — one that was
 * left running ("close and keep running", see CloseTabsDialog) or one it
 * never opened. Only the server knows the title, and the session id an event
 * carries is not a name a user recognizes, so the notification path reads
 * the title on demand. Best-effort: a session that is gone (or a peer that
 * is unreachable) falls back to the id, which is what notifications named
 * before. */
async function detachedSessionName(key: string): Promise<string> {
  const session = sessionApi(key);
  try {
    return (await session.getSession()).name;
  } catch {
    return session.sessionId;
  }
}

/** Where a click on the session's notification opens: the stella agent's
 * conversation for a stella session (its persona), else the session's own
 * code-mode screen. A session with no open tab is read from the server
 * through `load`, because a stella conversation never has one. Exported
 * for tests. */
export async function sessionNotificationRoute(
  key: string,
  info: SessionView["info"] | undefined,
  load: () => Promise<{ personaId?: string }>,
): Promise<string> {
  const codeRoute = () =>
    urlOf({ route: { kind: "code", tabKey: key }, settings: null });
  if (info?.personaId !== undefined) {
    return `/agents/${encodeURIComponent(info.personaId)}`;
  }
  if (info !== undefined) return codeRoute();
  try {
    const session = await load();
    if (session.personaId !== undefined) {
      return `/agents/${encodeURIComponent(session.personaId)}`;
    }
  } catch {
    // Gone or unreachable: the code-mode screen is still the best address.
  }
  return codeRoute();
}

/** Session views plus the WebSocket event stream that feeds them:
 * reconnect with resync on drop, state sync while disconnected and on
 * tab-return, revision-based gap detection and probing while connected, and
 * per-view error recording. The returned setViews is shared with the tab
 * and session action logic, and seedRevision lets the tab paths (which
 * apply a snapshot themselves) seed the revision marker of a restored tab;
 * resyncPanels fetches the panel snapshots of a single tab (a tab reopened
 * on a session whose run is still going has them missing).
 * `onConnectionLost` fires on every WS close (the desktop health monitor
 * uses it to arm its server-down banner); `onConnectionOpen` fires on every
 * (re)connect. */
export function useSessionEvents(
  options: {
    onConnectionLost?: () => void;
    onConnectionOpen?: () => void;
  } = {},
) {
  const [views, setViews] = useState<Map<string, SessionView>>(new Map());
  const viewsRef = useRef(views);
  // The failure text a view shows is written in the language the app is in
  // when the failure happens.
  const t = useT();
  // Per-tab revision marker: the last event count this client has accounted
  // for (seeded from a snapshot, advanced by every event). A frame whose
  // count skips ahead means frames were lost, and a probe that reads a
  // higher count than this means events never arrived — both re-read the
  // snapshot (see handleEvent and the probe below). Refs, not view state:
  // tracking must not re-render, and every event updates it.
  const revsRef = useRef(new Map<string, number>());
  // Ref writes happen in an effect: writing during render breaks under
  // concurrent rendering. The WS event handler reads the ref, so it always
  // sees the latest views.
  useEffect(() => {
    viewsRef.current = views;
  }, [views]);

  /** Seed one tab's revision marker from the snapshot its view was built
   * from. The tab restore and reopen paths apply such a snapshot themselves
   * (useTabs), outside syncState: without this, a tab restored from a
   * snapshot would start watching for lost frames only after its next full
   * sync. A marker is never lowered — an event that arrived meanwhile is
   * newer than the snapshot it raced. */
  const seedRevision = useCallback((key: string, rev: number) => {
    const known = revsRef.current.get(key);
    if (known === undefined || rev > known) revsRef.current.set(key, rev);
  }, []);

  /** Re-fetch the session snapshot (the transcript plus the live state the
   * event stream cannot restore: run state, pending questions, last error,
   * title), the todo plan, the task snapshots, and the background-command
   * snapshots for every open tab — or only for `keys`, which the
   * peer-stream recovery uses to re-read just the peer that came back —
   * and merge them in without duplicating what is already shown. Runs on
   * reconnect, on a short interval while the socket is down, and when a
   * connected tab returns to the foreground, so a run that completes while
   * the socket was down — and todo/task/background mutations whose snapshot
   * events were lost — are not missed until the next WS drop. The todo plan
   * is a snapshot fetch (the events only fire on mutations), so the fetched
   * state replaces the view's plan wholesale; tasks merge per agent id so
   * live deltas are preserved. The snapshot also carries the server's run
   * state, which is what tells a view that (re)connected mid-run that the
   * run is still going — `agent_start` is never replayed (see
   * applyRunState). */
  const syncState = useCallback(
    async (keys?: string[]) => {
      const ids = keys ?? [...viewsRef.current.keys()];
      // The live state as it stood when the fetch started. An event that
      // changes a piece while the snapshot is in flight is newer than the
      // snapshot, so that piece must not be applied on top (a run that just
      // ended must not be resurrected by a snapshot read a moment earlier,
      // and a question that just arrived must not be dropped by one). A tab
      // that closed since the call has no entry: its snapshot is applied
      // wholesale (and the view is gone anyway).
      const stateBefore = new Map<
        string,
        {
          started: number | undefined;
          ended: number | undefined;
          questions: SessionView["pendingQuestions"];
          error: string | undefined;
          name: string;
        }
      >();
      for (const id of ids) {
        const v = viewsRef.current.get(id);
        if (v === undefined) continue;
        stateBefore.set(id, {
          started: v.agentStartedAt,
          ended: v.agentEndedAt,
          questions: v.pendingQuestions,
          error: v.error,
          name: v.info.name,
        });
      }
      const snapshots = new Map<string, SessionSnapshot>();
      await Promise.all(
        ids.map(async (id) => {
          // Fetch independently: one failing (e.g. the session was deleted)
          // must not drop the other.
          try {
            snapshots.set(id, await sessionApi(id).getMessages());
          } catch {
            // Server not reachable yet; keep the current transcript.
          }
          // The snapshot carries the panels too (todos, tasks, backgrounds):
          // one request per tab, not four.
        }),
      );
      // Seed the revision marker of every session whose snapshot arrived: a
      // later gap (or probe) can then tell whether this view has seen
      // everything.
      for (const [id, snapshot] of snapshots) {
        seedRevision(id, snapshot.rev);
      }
      if (snapshots.size === 0) return;
      setViews((prev) => {
        // Nothing changed keeps the map's identity (so App does not re-render
        // on a sync that learned nothing new).
        let next: Map<string, SessionView> | null = null;
        for (const id of ids) {
          // The rules (live state wins over the snapshot, panels merge or
          // replace, nothing changed keeps the view's identity) live in
          // events.applySnapshot, where they are unit-tested.
          const v = (next ?? prev).get(id);
          if (v === undefined) continue;
          const nextView = applySnapshot(
            v,
            { snapshot: snapshots.get(id) },
            stateBefore.get(id),
          );
          if (nextView === v) continue;
          next ??= new Map(prev);
          next.set(id, nextView);
        }
        return next ?? prev;
      });
    },
    [seedRevision],
  );

  /** Re-read one open tab's panel snapshots (sub-agent tasks, background
   * commands) and merge them in. Asked for when a tab is opened on a
   * session whose run is still going — a session left running with "close
   * and keep running" and reopened from the session history: the transcript
   * snapshot does not carry the panels, and the task/background events only
   * update rows that are already there, so a background command running
   * since before the reopen would stay invisible until the next resync.
   * Panels only, so the live state a run may have changed meanwhile is never
   * overwritten (see events.applySnapshot). */
  const resyncPanels = useCallback(
    async (key: string) => {
      const panels = await fetchPanels(key);
      if (panels === undefined) return;
      setViews((prev) => {
        const v = prev.get(key);
        if (v === undefined) return prev;
        const nextView = applySnapshot(v, panels, undefined);
        if (nextView === v) return prev;
        const next = new Map(prev);
        next.set(key, nextView);
        return next;
      });
    },
    [setViews],
  );

  /** Read the history before the window a tab has loaded (the reader
   * reached the top of the transcript) and put it in front.
   *
   * Each tab reads one page at a time; a request already in flight is not
   * repeated (the reader can reach the top again while it lands), and the
   * cursor the snapshot answers with is the next page's. A session whose
   * history changed under the cursor (a rewind removed the message it named)
   * answers with a conflict: the tab then reads its newest window again,
   * which restores a cursor that exists instead of retrying forever.
   *
   * Returns whether a read started, which the scroll hook uses to hold the
   * reader's position while the page lands. */
  const loadingOlder = useRef(new Set<string>());
  // The hook that started a read knows when it ended: the scroll hook needs
  // that to release the position it holds (a read that adds nothing must not
  // freeze the reader where they are).
  const [olderLoading, setOlderLoading] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const markLoading = useCallback((key: string, loading: boolean) => {
    setOlderLoading((prev) => {
      if (prev.has(key) === loading) return prev;
      const next = new Set(prev);
      if (loading) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const loadOlder = useCallback(
    (key: string): boolean => {
      const view = viewsRef.current.get(key);
      if (view === undefined || view.older === null) return false;
      if (loadingOlder.current.has(key)) return false;
      const cursor = view.older;
      loadingOlder.current.add(key);
      markLoading(key, true);
      void (async () => {
        try {
          await readOlderPage({
            cursor,
            read: (at) => sessionApi(key).getMessages({ older: at }),
            apply: (page, at) =>
              setViews((prev) => {
                const current = prev.get(key);
                if (current === undefined || current.older !== at) {
                  return prev;
                }
                const history = prependOlderWindow(
                  current,
                  page.messages,
                  page.older,
                );
                if (history === current) return prev;
                const next = new Map(prev);
                next.set(key, { ...current, ...history });
                return next;
              }),
            // The reader's position is kept by the scroll hook.
            recover: () => syncState([key]),
          });
        } finally {
          loadingOlder.current.delete(key);
          markLoading(key, false);
        }
      })();
      return true;
    },
    [markLoading, setViews, syncState],
  );

  /** Text deltas of the frames received since the last animation frame, per
   * tab key. The server already batches one run's tokens into one frame per
   * display interval (see core/shared/ws-batch.ts), but a busy machine can
   * deliver several frames before the browser paints once; applying each in
   * turn re-renders the whole view (and re-lays out the transcript) several
   * times per frame. The buffer makes the state update once per painted
   * frame, and every other event flushes it first so the text can never
   * arrive after the message it belongs to. */
  const pendingDeltas = useRef(new Map<string, string>());
  const deltaFrame = useRef<number | undefined>(undefined);

  /** Write the buffered deltas into the views (one state update per tab). */
  const flushDeltas = useCallback(() => {
    if (deltaFrame.current !== undefined) {
      cancelAnimationFrame(deltaFrame.current);
      deltaFrame.current = undefined;
    }
    if (pendingDeltas.current.size === 0) return;
    const batch = pendingDeltas.current;
    pendingDeltas.current = new Map();
    setViews((prev) => {
      let next: Map<string, SessionView> | null = null;
      for (const [key, text] of batch) {
        const target = (next ?? prev).get(key);
        if (target === undefined) continue;
        const nextView = applyEvent(
          {
            type: "message_delta",
            sessionId: target.info.id,
            delta: text,
          },
          target,
        );
        if (nextView === null || nextView === target) continue;
        next ??= new Map(prev);
        next.set(key, nextView);
      }
      return next ?? prev;
    });
  }, [setViews]);

  /** Clear per-session transient state (stuck streaming/tool indicators)
   * and re-fetch the session snapshot and the panel snapshots, so nothing
   * is lost after a WS drop. The run state, the pending questions and the
   * last error are deliberately kept: this view cannot tell what happened
   * while the socket was down, and clearing them is what used to leave a
   * live run rendered as 作業完了 (and a pending question unanswerable)
   * until the next `agent_start`. syncState reconciles all of them from the
   * server's answer (the snapshot carries them). */
  const resync = useCallback(async () => {
    // Buffered text was produced before this resync: write it first, or the
    // reset below would drop the last frame of a reply.
    flushDeltas();
    setViews((prev) => {
      const next = new Map(prev);
      for (const [id, v] of next) {
        next.set(id, {
          ...v,
          streamingText: "",
          liveTools: [],
          runningTools: new Map(),
          thinkingStartAt: undefined,
        });
      }
      return next;
    });
    await syncState();
  }, [flushDeltas, syncState]);

  /** Apply a WS event to the matching session view (pure reducer). Events
   * carry the peer id ("" = this server); the tab key resolves the view.
   * Session events also carry the emitting server's revision, which is what
   * detects a lost frame without another round trip.
   *
   * `agent_end` and `question` events additionally arm an OS notification
   * when the app is hidden (the notify module decides): the reducer below
   * must stay the single writer of view state, so notification sends are
   * fire-and-forget and never block or reorder the state update. */
  const handleEvent = useCallback(
    (
      event: ClientEvent & {
        peerId?: string;
        rev?: number;
        /** Events this frame accounts for when the server batched several
         * (see revisionGap). Absent on a frame that carries exactly one. */
        events?: number;
      },
    ) => {
      if (event.type === "session_created") return;
      // The agent list is not a session: its stream carries this event to
      // the sidebar (see useStellaAgents), and a code-mode tab has nothing
      // to do with it.
      if (event.type === "stella_agents_changed") return;
      // A peer's relay came back: the sessions watched through it may have
      // missed events while it was down (the peer's own stream drops are
      // invisible otherwise), so re-read their snapshots — and only theirs.
      // The gap announcement (`connected: false`) needs no reaction: the
      // views keep what they have until the relay is back.
      if (event.type === "peer_stream") {
        if (event.connected) {
          const keys = keysForPeer(viewsRef.current.keys(), event.peerId);
          if (keys.length > 0) void syncState(keys);
        }
        return;
      }
      const key = tabKey(event.peerId ?? "", event.sessionId);
      // Text deltas are buffered until the next frame (see pendingDeltas):
      // several frames can land between two paints, and each one would
      // otherwise re-render the whole transcript.
      if (event.type === "message_delta") {
        const buffered = pendingDeltas.current.get(key) ?? "";
        pendingDeltas.current.set(key, buffered + event.delta);
        if (deltaFrame.current === undefined) {
          deltaFrame.current = requestAnimationFrame(() => {
            deltaFrame.current = undefined;
            flushDeltas();
          });
        }
        return;
      }
      // Every other event is about a different thing (a tool started, a
      // message is complete): it must land after the text that precedes it,
      // so the buffer goes first.
      flushDeltas();
      // A revision that skips ahead means frames were lost (a socket that
      // died without a close event, a peer's relay gap): this tab's view
      // cannot be trusted, so re-read its snapshot. Only the client's own
      // open tabs are tracked — the stream carries every session's events,
      // and the first frame of an untracked session only seeds the marker
      // (nothing was expected before it). `events` is the frame's own count
      // of the events it covers, so a batched delta frame (the server sends
      // one per display interval, see core/shared/ws-batch.ts) is not read
      // as a gap.
      if (event.rev !== undefined && viewsRef.current.has(key)) {
        const known = revsRef.current.get(key);
        if (revisionGap(known, event.rev, event.events ?? 1)) {
          void syncState([key]);
        }
        revsRef.current.set(key, event.rev);
      }
      if (event.type === "agent_end" || event.type === "question") {
        const view = viewsRef.current.get(key);
        // A notification for a session with no open tab must still name it:
        // the title then comes from the server, and only if the toast is
        // actually shown (see notify.SessionName).
        const name: string | (() => Promise<string>) =
          view?.info.name ?? (() => detachedSessionName(key));
        const route = () =>
          sessionNotificationRoute(key, view?.info, () =>
            sessionApi(key).getSession(),
          );
        if (event.type === "agent_end") {
          // A duplicate delivery (same run's end seen twice) must not
          // notify twice: the first end stamps agentEndedAt, and only a
          // new agent_start clears it for the next run. A silent routine
          // left nothing in the conversation, so its end is not announced
          // either (see ClientEvent's `agent_end`).
          if (view?.agentEndedAt === undefined && event.silent !== true) {
            // The run carries what it said, so the toast says it too (the
            // same body the installed app's notification has).
            void maybeNotifyAgentEnd(name, event.reply, route);
          }
        } else {
          // Same dedup contract as the reducer's pendingQuestions: a
          // re-delivered question (same tool call) notifies once.
          if (
            !view?.pendingQuestions.some(
              (q) => q.toolCallId === event.toolCallId,
            )
          ) {
            void maybeNotifyQuestion(name, event.questions, route);
          }
        }
      }
      setViews((prev) => {
        const target = prev.get(key);
        if (!target) return prev;
        const nextView = applyEvent(event, target);
        if (nextView === null || nextView === target) return prev;
        const next = new Map(prev);
        next.set(key, nextView);
        return next;
      });
    },
    [flushDeltas, syncState],
  );

  /** Record an error on a session view (no-op when the tab is gone). The
   * key is the composite tab key (peerId:sessionId). The failure is
   * described in the language the view is read in NOW: `view.error` is a
   * string, so the translation happens here, where the failure is still an
   * object that knows what kind of failure it was (see describeError). */
  const setViewError = useCallback(
    (key: string, error: unknown) => {
      const text = describeError(error, t);
      setViews((prev) => {
        const current = prev.get(key);
        if (!current) return prev;
        const next = new Map(prev);
        next.set(key, { ...current, error: text });
        return next;
      });
    },
    [t],
  );

  useEffect(() => {
    let disposed = false;
    let syncTimer: ReturnType<typeof setInterval> | undefined;
    // Whether the event stream is currently connected. While it is up the
    // events are the live source; while it is down a short-interval sync
    // covers everything (see syncState). The flag lives in this effect's
    // closure — it runs once (all callbacks are stable) — and is updated
    // from the stream's open/close callbacks.
    let connected = false;

    const stopSyncTimer = () => {
      if (syncTimer !== undefined) {
        clearInterval(syncTimer);
        syncTimer = undefined;
      }
    };
    const startSyncTimer = () => {
      if (syncTimer !== undefined) return;
      syncTimer = setInterval(() => {
        syncState();
      }, DISCONNECTED_SYNC_INTERVAL_MS);
    };

    // While connected, verify on a low interval that this view has seen
    // every event of its open tabs (see revsRef): one tiny request per tab,
    // and a snapshot re-read only when a count moved. A socket that died
    // without a close event, or a peer relay gap, is then noticed within an
    // interval instead of at the next reconnect.
    const stopProbe = startRevisionProbe({
      knownRevision: (key) => revsRef.current.get(key),
      remember: (key, revision) => revsRef.current.set(key, revision),
      readRevision: async (key) => (await sessionApi(key).getRevision()).rev,
      onMoved: (key) => void syncState([key]),
      // Only the open tabs: a key with no view has nothing to compare.
      keys: () =>
        [...revsRef.current.keys()].filter((key) => viewsRef.current.has(key)),
      enabled: () => connected,
      disposed: () => disposed,
    });

    // One socket at a time, with the shared reconnect rule (reconnect.ts).
    // A close re-syncs and lets the controller schedule the retry; an open
    // re-syncs again and stops the fallback interval — the stream is the
    // live source once more.
    const stream = createStreamController({
      stopped: () => disposed,
      connect: ({ onEvent, onClose, onOpen }) =>
        connectEvents(onEvent, onClose, onOpen),
      onEvent: handleEvent,
      onClose: () => {
        connected = false;
        // The server may be gone (not just the socket): arm the desktop
        // health monitor so its banner can classify and offer restart.
        options.onConnectionLost?.();
        startSyncTimer();
        resync();
      },
      onOpen: () => {
        connected = true;
        stopSyncTimer();
        options.onConnectionOpen?.();
        resync();
      },
    });

    // Opportunistic sync: a run that finishes entirely inside a disconnect
    // window — or a todo mutation whose snapshot event was lost — would
    // otherwise only appear at the next reconnect. While connected the WS
    // delivers the events, so a tab returning to the foreground is the only
    // moment a missed state gets re-synced (the interval covers the
    // disconnected case).
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      // A hidden page's animation frames are suspended: whatever text was
      // buffered before it hid is still pending, and must land before the
      // resync below compares the view with the server's snapshot.
      flushDeltas();
      if (connected) syncState();
      // Tab returns to foreground while disconnected: try to reconnect
      // immediately instead of waiting for the backoff timer.
      else stream.connect();
    };
    document.addEventListener("visibilitychange", onVisibility);
    stream.connect();

    return () => {
      disposed = true;
      stream.close();
      stopSyncTimer();
      stopProbe();
      // Text buffered for the next frame must land before the views are
      // left alone (the page may be navigating away, and the snapshot on
      // return would be the only remaining source).
      flushDeltas();
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // options.* are stable callbacks from the caller (App wires the health
    // monitor's noteFailure once); re-subscribing the socket on every App
    // render would flap the connection, so the effect stays mount-only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushDeltas, handleEvent, resync, syncState]);

  /** Forget the revision markers of tabs that no longer exist. A marker is
   * only ever added (an event advances it, a snapshot seeds it), so a long
   * session that opens and closes many tabs would grow the map for the life
   * of the page. Nothing reads a closed tab's marker — the probe skips keys
   * without a view — but keeping it is pure garbage. Buffered text of a
   * closed tab would also keep arriving on the next frame, which would
   * resurrect a view that is gone (the reducer finds no target and drops it,
   * but there is no reason to carry the text). */
  const forgetRevisions = useCallback((keys: Iterable<string>) => {
    for (const key of keys) {
      revsRef.current.delete(key);
      pendingDeltas.current.delete(key);
    }
  }, []);

  return {
    views,
    setViews,
    setViewError,
    seedRevision,
    forgetRevisions,
    resyncPanels,
    loadOlder,
    olderLoading,
  };
}
