import type { RefObject } from "preact/compat";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import {
  restoreScrollTop,
  TranscriptPositionStore,
} from "./transcript-positions.ts";
import { useReducedMotion } from "./useMediaQuery.ts";

/** The scroll contract of a transcript: stay pinned to the newest content
 * while the reader is at the bottom, never yank them back when they scroll up,
 * force the jump once after a submit (the sent message arrives
 * asynchronously, so the intent is remembered until the content changes), and
 * read the history before the loaded window when the reader reaches the top,
 * without moving the lines they are reading. */
export interface TranscriptScroll {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Call when a message is submitted. */
  pinOnNextContent: () => void;
  /** True while the reader has scrolled away from the newest content. */
  scrolledUp: boolean;
  /** Jump to the newest content and resume following it. */
  scrollToBottom: () => void;
}

export interface TranscriptScrollOptions {
  /** Ask for the history before the loaded window. Return true when a read
   * started (the reader's position is then held until it lands); false when
   * there is nothing more to read. */
  onReachTop?: () => boolean;
  /** Whether a read the hook asked for is still in flight. Reaching false
   * releases a held position even when the read added nothing. */
  loadingOlder?: boolean;
  /** Identity of the first message the transcript holds (see the web's
   * messageKey). A change means history was inserted above it. */
  firstMessageKey?: string;
  /** Bumped by the view when a message is submitted. The transcript that
   * OWNS the scroll element is the one that has to react, so the intent
   * travels as a prop instead of being called on the caller's own (empty)
   * hook instance: the composer's view has no scroll element, and calling
   * `pinOnNextContent` there set a flag on a ref nobody read. */
  pinToken?: number;
  /** Whether the transcript is on screen. A pane another tab is showing is
   * kept mounted with `hidden` (see components/SessionPane), so its element
   * has no box: every measurement reads zero, and the "the window is shorter
   * than the transcript" rule below would page through history nobody is
   * looking at. A hidden transcript neither follows the newest content nor
   * reads older windows, and its position is put back when it is shown (see
   * the restore below). */
  active?: boolean;
  /** Identity of the conversation the scroll element is drawing. When it
   * changes, the outgoing key's position is stored and the new key's is
   * restored: a stella transcript stays mounted while the view swaps its
   * conversation, so without a key the next conversation opened at the
   * pixel offset the previous one was left at. A transcript that never
   * swaps (code mode) leaves it unset, and its positions go to a store
   * only this hook instance reads. */
  scrollKey?: string;
  /** Where positions are kept by scroll key. The caller passes one when
   * the memory must outlive the transcript's mount — a loading skeleton
   * unmounts it — and leaves it out otherwise. */
  scrollPositions?: TranscriptPositionStore;
}

/** Distance from the top (px) at which the previous window is requested. */
const OLDER_DISTANCE = 48;

/** How far from the bottom still counts as following the newest content. */
const STICK_DISTANCE = 80;

/** スムーススクロールの解放期限。ブラウザの smooth は数百 ms で終わるが
 * `scrollend` の無いエンジンもあるため、タイマーを最後の保険にする。 */
const GLIDE_RELEASE_MS = 800;

/**
 * The scroll contract of one transcript.
 *
 * The transcript holds a WINDOW of the session's history (see the core's
 * session/transcript-window.ts), so the reader reaches a point where what they
 * want is not loaded: the window before the loaded one has to be read when the
 * top comes into view. Reading it inserts content above the reader, which
 * would otherwise shift every line they are looking at; the held position
 * compensates by the height the transcript gained.
 */
export function useTranscriptScroll(
  options: TranscriptScrollOptions = {},
): TranscriptScroll {
  const scrollRef = useRef<HTMLDivElement>(null);
  const userScrolledUp = useRef(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const pendingSubmit = useRef(false);
  /** The reader's offset at the last scroll event. A hidden pane loses its
   * own (see the restore below), and the offset they left is the one to put
   * back. */
  const shownTop = useRef(0);
  /** Whether this transcript is on screen. The listeners below are installed
   * once (a prop cannot be a dependency of them), so they read it from a
   * ref. */
  const active = options.active !== false;
  const activeRef = useRef(active);
  activeRef.current = active;
  /** Where the reader was when an older window was requested, with the first
   * message the transcript held at that moment. */
  const anchor = useRef<{
    height: number;
    top: number;
    key: string | undefined;
  } | null>(null);
  /** A read is in flight for the held position: the follow-to-bottom must not
   * undo it, and a second reach for the top must not start another. */
  const holding = useRef(false);
  /** The offset this hook last scrolled to, with the content height at that
   * moment. A scroll event fires one frame after the write, and a message can
   * land in between: the event then reports the offset written for the old
   * height, and the distance to the bottom is the height the content gained,
   * not a move by the reader. Comparing both remembers whose scroll it was. */
  const ownWrite = useRef<{ top: number; height: number } | null>(null);
  /** reduced-motion 設定をコールバック内で読むための ref。スクロール先の
   * behavior は呼び出しのたびに決めるので、最新値を ref 経由で参照する。 */
  const reducedMotion = useReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  /** scrollToBottom が始めたスムーススクロールの進行中フラグ。途中経過の
   * scrollTop は echo にも読者の操作にも一致しないので、終わるまで
   * 追従判定を止めるためのもの。 */
  const glide = useRef(false);
  const glideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  /** スムーススクロールの終端。`scrollend`・読者の介入・タイマーの
   * どれが先に来ても一度だけ閉じる。 */
  const endGlide = useCallback(() => {
    glide.current = false;
    if (glideTimer.current !== undefined) {
      clearTimeout(glideTimer.current);
      glideTimer.current = undefined;
    }
  }, []);

  // The latest callbacks and keys, so the listeners are installed once and can
  // never call a stale closure (a page may be in flight while the reader keeps
  // scrolling).
  const onReachTopRef = useRef(options.onReachTop);
  onReachTopRef.current = options.onReachTop;
  const firstKeyRef = useRef(options.firstMessageKey);
  firstKeyRef.current = options.firstMessageKey;
  /** Where each scroll key's last position is kept: the caller's store when
   * the memory must outlive this hook's mount (a stella transcript is
   * replaced by the loading skeleton and remounted), else one per
   * instance — what the code-mode transcript gets, its positions never
   * read back past the one key it never changes. */
  const ownPositions = useRef<TranscriptPositionStore | null>(null);
  const positions =
    options.scrollPositions ??
    (ownPositions.current ??= new TranscriptPositionStore());
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  /** The conversation the element currently draws, read by the listeners
   * installed once (a prop cannot be their dependency). */
  const scrollKeyRef = useRef(options.scrollKey);
  scrollKeyRef.current = options.scrollKey;
  const scrollKey = options.scrollKey;

  /** Ask for the window before the loaded one, holding the reader's place.
   * Returns whether a read started. */
  const reachTop = useCallback((el: HTMLDivElement): boolean => {
    if (holding.current) return true;
    const started = onReachTopRef.current?.() === true;
    if (!started) return false;
    holding.current = true;
    anchor.current = {
      height: el.scrollHeight,
      top: el.scrollTop,
      key: firstKeyRef.current,
    };
    return true;
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    /** Scroll to `top` and remember the write (see ownWrite). */
    const write = (top: number) => {
      el.scrollTop = top;
      // 直接代入はブラウザのスムーススクロールを中断するので、進行中の
      // glide はここで畳む（ストリーミング追従が滑走を即時に上書きする）。
      endGlide();
      ownWrite.current = { top: el.scrollTop, height: el.scrollHeight };
    };
    /** The frame a coalesced pin is scheduled on (see pin below). */
    let pinFrame: number | undefined;
    const pinNow = () => {
      pinFrame = undefined;
      // A hidden pane has no box to scroll; the moment it is shown again is
      // owned by the restore below.
      if (!activeRef.current) return;
      if (pendingSubmit.current) {
        pendingSubmit.current = false;
        // The reader asked for the newest content by sending: whatever they
        // were reading before, the follow is on again. Without this, the
        // echo of the jump below (seen after a long message grew the
        // transcript) marked them as scrolled up and the follow stopped for
        // the rest of the conversation.
        userScrolledUp.current = false;
        setScrolledUp(false);
        write(el.scrollHeight);
        return;
      }
      // A held position belongs to a page that is landing: the content it
      // adds must not push the reader to the bottom.
      if (holding.current) return;
      if (!userScrolledUp.current) write(el.scrollHeight);
    };
    // A ResizeObserver fires once per layout change, and a streaming reply
    // changes the layout many times within one frame. Writing scrollTop per
    // notification forces a synchronous reflow each time; the coalesced
    // write does it once, at the frame the browser is about to paint.
    const pin = () => {
      if (pinFrame !== undefined) return;
      pinFrame = requestAnimationFrame(pinNow);
    };
    const onScroll = () => {
      shownTop.current = el.scrollTop;
      /** Where the current key's reader is now — recorded on every event,
       * including the ones the glide and echo checks return early on: the
       * store always holds the offset this conversation would open at if
       * it were swapped back to this frame. */
      const remember = (scrolledUpNow: boolean) => {
        const key = scrollKeyRef.current;
        if (key === undefined) return;
        positionsRef.current.remember(key, {
          top: el.scrollTop,
          scrolledUp: scrolledUpNow,
        });
      };
      // スムーススクロールの途中経過は echo にも読者の操作にも当たらない。
      // ここで判定すると userScrolledUp が立って追従が止まるため、着くまで
      // 分類そのものを見送る（着陸後の位置は次のイベントで正しく評価される）。
      if (glide.current) {
        remember(userScrolledUp.current);
        return;
      }
      // The echo of this hook's own write, seen after the content changed
      // height: its distance is the growth, not the reader moving. Reading it
      // as a move is what stopped the follow after a long message was sent —
      // the transcript grew by more than STICK_DISTANCE between the jump and
      // the event that reported it.
      const echo = ownWrite.current;
      ownWrite.current = null;
      if (
        echo !== null &&
        el.scrollTop === echo.top &&
        el.scrollHeight !== echo.height
      ) {
        remember(userScrolledUp.current);
        return;
      }
      const away =
        el.scrollHeight - el.scrollTop - el.clientHeight >= STICK_DISTANCE;
      userScrolledUp.current = away;
      setScrolledUp(away);
      remember(away);
      // Not at the top: nothing to read before, and the position the reader
      // is at now is the one worth keeping.
      if (el.scrollTop > OLDER_DISTANCE) return;
      reachTop(el);
    };
    // The first pin runs synchronously: a restored transcript must open at
    // its bottom (a deferred write would paint the top first).
    pinNow();
    el.addEventListener("scroll", onScroll, { passive: true });
    // `scrollend` は着陸の合図、wheel/pointerdown は読者が滑走を引き継いだ
    // 合図。どちらも無ければ scrollToBottom 側のタイマーが解放する。
    el.addEventListener("scrollend", endGlide);
    el.addEventListener("wheel", endGlide, { passive: true });
    el.addEventListener("pointerdown", endGlide, { passive: true });
    // A ResizeObserver fires on every layout change (streaming deltas, tool
    // state, images, error rows), so the follow needs no list of sources.
    const observer = new ResizeObserver(pin);
    observer.observe(el);
    const content = el.firstElementChild;
    if (content) observer.observe(content);
    return () => {
      if (pinFrame !== undefined) cancelAnimationFrame(pinFrame);
      if (glideTimer.current !== undefined) {
        clearTimeout(glideTimer.current);
      }
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("scrollend", endGlide);
      el.removeEventListener("wheel", endGlide);
      el.removeEventListener("pointerdown", endGlide);
      observer.disconnect();
    };
  }, [reachTop, endGlide]);

  // A window shorter than the transcript shows no scrollbar, so no scroll
  // event can ask for the page that would fill it. Read until the transcript
  // overflows (or the history ends), one page per landing. A hidden pane has
  // no box at all, so it would read as "0 < 1" and keep paging for nobody.
  const firstKey = options.firstMessageKey;
  const loadingOlder = options.loadingOlder === true;
  useEffect(() => {
    if (!active) return;
    if (loadingOlder) return;
    const el = scrollRef.current;
    if (!el || el.scrollHeight > el.clientHeight + 1) return;
    reachTop(el);
  }, [active, firstKey, loadingOlder, reachTop, scrollKey]);

  // The conversation this element draws has a position of its own, kept
  // under scrollKey: the element is reused across conversations, so the key
  // switching means saving where the outgoing conversation's reader was and
  // putting the incoming one back where they left it — at its live edge,
  // where messages that arrived meanwhile land, when there is nothing
  // saved. A first mount restores too: a transcript remounted after the
  // loading skeleton must not open at a bottom the reader never chose.
  // Declared before the hidden-pane restore below so its refs are the ones
  // that restore reads when the two run in one commit.
  const appliedKey = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = appliedKey.current;
    appliedKey.current = scrollKey;
    if (previous !== undefined && previous !== scrollKey) {
      // The outgoing key's last position. Scroll events record it
      // continuously, but the element can leave holding an offset no event
      // reported yet — a write still echoing, a clamp the browser applied
      // silently.
      positionsRef.current.remember(previous, {
        top: shownTop.current,
        scrolledUp: userScrolledUp.current,
      });
    }
    if (scrollKey === undefined) return;
    // Everything in flight belongs to the conversation that left: a
    // pending submit pin, a held anchor for a page still being read, an
    // unfinished glide.
    pendingSubmit.current = false;
    anchor.current = null;
    holding.current = false;
    endGlide();
    const saved = positionsRef.current.get(scrollKey);
    if (!activeRef.current) {
      // A hidden pane has no box to write into: the restored position goes
      // to the refs the active-restore below reads when the pane is shown.
      userScrolledUp.current = saved?.scrolledUp === true;
      shownTop.current = saved?.top ?? 0;
      setScrolledUp(userScrolledUp.current);
      return;
    }
    const el = scrollRef.current;
    if (el === null) return;
    el.scrollTop = restoreScrollTop(saved, el.scrollHeight, el.clientHeight);
    // The write's echo must not be read as the reader moving (see
    // ownWrite).
    ownWrite.current = { top: el.scrollTop, height: el.scrollHeight };
    shownTop.current = el.scrollTop;
    // Classify by the distance actually restored, not by the saved flag:
    // content that shrank since (a rewind) can put the saved offset AT the
    // bottom, and a stale "scrolled up" would leave the jump button
    // showing on a conversation already at its live edge.
    const away =
      el.scrollHeight - el.scrollTop - el.clientHeight >= STICK_DISTANCE;
    userScrolledUp.current = away;
    setScrolledUp(away);
  }, [scrollKey, endGlide]);

  // A hidden pane keeps no box, so the engine drops its scroll offset: the
  // element reads 0 when the pane is shown again. Coming back puts the reader
  // where they were — on the line they were reading if they had scrolled up,
  // at the bottom if they were following the newest content (which is where
  // this view opened when a tab switch rebuilt it). Before paint, so neither
  // position shows for a frame first.
  useLayoutEffect(() => {
    if (!active) return;
    const el = scrollRef.current;
    if (el === null) return;
    el.scrollTop = userScrolledUp.current ? shownTop.current : el.scrollHeight;
  }, [active]);

  // The reader's position survives content inserted above it: the transcript
  // grew by (height now - height then), so adding that to the old offset keeps
  // the same line under the pointer. Runs after the DOM was updated (a layout
  // effect) and before the browser paints the new height.
  useLayoutEffect(() => {
    const held = anchor.current;
    const el = scrollRef.current;
    if (held === null || el === null) return;
    // Nothing was inserted (the history's beginning, a failed read): release
    // the position so scrolling behaves normally again.
    if (held.key === firstKey) {
      if (!loadingOlder) {
        anchor.current = null;
        holding.current = false;
      }
      return;
    }
    anchor.current = null;
    holding.current = false;
    // The reader left the top while the page was in flight: their position is
    // the one to keep, and it is already where they put it.
    if (held.top > OLDER_DISTANCE) return;
    el.scrollTop = held.top + (el.scrollHeight - held.height);
  }, [firstKey, loadingOlder]);

  /** Force the next content change to scroll to the bottom. The hook's own
   * view can call it; a parent that does not own the element passes
   * `pinToken` instead (see TranscriptScrollOptions.pinToken). */
  const pinOnNextContent = useCallback(() => {
    pendingSubmit.current = true;
    holding.current = false;
    anchor.current = null;
    userScrolledUp.current = false;
    setScrolledUp(false);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    endGlide();
    // Remember this write like the pin's (see ownWrite): a long message lands
    // between it and its scroll event, and that event must not be read as the
    // reader scrolling away.
    ownWrite.current = { top: el.scrollTop, height: el.scrollHeight };
  }, [endGlide]);

  /** Jump back to the live edge of the transcript. */
  const scrollToBottom = useCallback(() => {
    userScrolledUp.current = false;
    setScrolledUp(false);
    holding.current = false;
    anchor.current = null;
    const el = scrollRef.current;
    if (!el) return;
    // reduced-motion では従来通りの瞬間移動。そうでなければ滑らせる:
    // 距離を移すことで「どれだけ離れて戻ったか」が見える（瞬間移動では
    // 上に積まれた分量が分からない）。
    if (reducedMotionRef.current) {
      el.scrollTop = el.scrollHeight;
      ownWrite.current = { top: el.scrollTop, height: el.scrollHeight };
      return;
    }
    glide.current = true;
    if (glideTimer.current !== undefined) {
      clearTimeout(glideTimer.current);
    }
    glideTimer.current = setTimeout(() => {
      glideTimer.current = undefined;
      glide.current = false;
    }, GLIDE_RELEASE_MS);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    // scrollTo は scrollHeight - clientHeight に clamp されるので、着地点の
    // 実値を echo として覚えておく（直接代入と同じルール）。
    ownWrite.current = {
      top: el.scrollHeight - el.clientHeight,
      height: el.scrollHeight,
    };
  }, []);

  // The parent's submit: pin once per token value. Tracked in a ref so the
  // effect does not re-run for the token alone (the pin itself is a one-shot
  // intent, not a re-render trigger).
  const lastPinToken = useRef(options.pinToken);
  useEffect(() => {
    if (options.pinToken === undefined) return;
    if (lastPinToken.current === options.pinToken) return;
    lastPinToken.current = options.pinToken;
    pinOnNextContent();
  }, [options.pinToken, pinOnNextContent]);

  return { scrollRef, pinOnNextContent, scrolledUp, scrollToBottom };
}
