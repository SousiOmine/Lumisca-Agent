import { useEffect, useState } from "preact/hooks";
import { stellaApi } from "../../api-stella.ts";
import { formatClockTime, formatDaySeparator } from "../../format.ts";
import { useFoldHeight } from "../../hooks/useFoldHeight.ts";
import { useLocale, useT } from "../../i18n.ts";
import { entryKey } from "../../stella-state.ts";
import type { StellaEntry } from "../../types.ts";

const SEARCH_DEBOUNCE_MS = 200;

export interface StellaSearchPanelProps {
  agentId: string;
  agentName: string;
  /** The query from the title bar's search field. Non-empty while this panel
   * is mounted; the field itself lives in the title bar. */
  query: string;
  /** Jump to a matching entry, reading the history before the loaded window
   * when the entry is older than it. Returns true when the entry was found
   * and scrolled into view. */
  onJumpToEntry: (key: string) => Promise<boolean>;
}

/** Results for the conversation search: queries the server across the full
 * stored transcript (including turns before compaction checkpoints) and lists
 * the hits under the title bar's search field. The query is typed in that
 * title bar field, never in a second input here. */
export function StellaSearchPanel({
  agentId,
  agentName,
  query,
  onJumpToEntry,
}: StellaSearchPanelProps) {
  const t = useT();
  const trimmedQuery = query.trim();
  const [results, setResults] = useState<StellaEntry[] | null>(null);
  const [searching, setSearching] = useState(trimmedQuery !== "");
  const [failed, setFailed] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  /** The hit whose jump is in flight: the entry may be older than the loaded
   * window, so reaching it can take a few reads. */
  const [jumpingKey, setJumpingKey] = useState<string | null>(null);
  /** The last jump could not reach its entry. */
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    if (trimmedQuery.length === 0) {
      setResults(null);
      setSearching(false);
      setFailed(false);
      setExpandedKey(null);
      setUnreachable(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setFailed(false);
    // A note about the previous query's jump does not describe this search.
    setUnreachable(false);
    const timer = setTimeout(() => {
      void stellaApi
        .search(agentId, trimmedQuery)
        .then((res) => {
          if (cancelled) return;
          setResults(res.entries);
        })
        .catch(() => {
          if (cancelled) return;
          setFailed(true);
          setResults(null);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [agentId, trimmedQuery]);

  const handleSelect = async (entry: StellaEntry) => {
    if (jumpingKey !== null) return;
    const key = entryKey(entry);
    setJumpingKey(key);
    setUnreachable(false);
    try {
      if (await onJumpToEntry(key)) return;
      // The entry is further back than the reads reached. Show what the hit
      // says and say why the transcript did not move; a press that changes
      // nothing reads as a broken control.
      setExpandedKey((prev) => (prev === key ? null : key));
      setUnreachable(true);
    } finally {
      setJumpingKey(null);
    }
  };

  const showStatus = !failed && (searching || results !== null);

  return (
    <div className="stella-search-panel">
      {showStatus && (
        <div className="stella-search-status" role="status">
          {searching
            ? t("chat.stella.activity.searching")
            : results === null
              ? null
              : t("chat.stella.search.count", { count: results.length })}
        </div>
      )}
      {failed && (
        <p className="stella-search-note error-text" role="alert">
          {t("chat.stella.search.failed")}
        </p>
      )}
      {unreachable && (
        <p className="stella-search-note" role="status">
          {t("chat.stella.search.unreachable")}
        </p>
      )}
      {results !== null && !failed && results.length === 0 && !searching && (
        <p className="stella-search-note" role="status">
          {t("chat.stella.search.empty")}
        </p>
      )}
      {results !== null && results.length > 0 && (
        <div className="stella-search-results">
          {results.map((entry) => {
            const key = entryKey(entry);
            return (
              <SearchHit
                key={key}
                entry={entry}
                agentName={agentName}
                expanded={expandedKey === key}
                jumping={jumpingKey !== null}
                jumpingThis={jumpingKey === key}
                onSelect={handleSelect}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** One hit in the list: a jump target, or — when the jump cannot reach the
 * entry — a folded quote that opens to show what the hit said. The text is
 * a 2-line clamp, so its open height is the same measured `grid-template-rows`
 * the routine panel uses (.fold-text), not .collapse's 0fr. */
function SearchHit({
  entry,
  agentName,
  expanded,
  jumping,
  jumpingThis,
  onSelect,
}: {
  entry: StellaEntry;
  agentName: string;
  expanded: boolean;
  jumping: boolean;
  jumpingThis: boolean;
  onSelect: (entry: StellaEntry) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const { foldRef, innerRef } = useFoldHeight<
    HTMLSpanElement,
    HTMLSpanElement
  >();
  const speaker =
    entry.role === "user" ? t("chat.stella.search.you") : agentName;
  const body =
    entry.text ||
    [
      ...entry.attachments.map((file) => file.displayName),
      ...entry.files.map((file) => file.name),
    ].join(", ");
  return (
    <button
      type="button"
      className={`stella-search-hit${expanded ? " expanded" : ""}`}
      onClick={() => onSelect(entry)}
      disabled={jumping}
      aria-busy={jumpingThis || undefined}
    >
      <span className="stella-search-hit-meta">
        <span className="stella-search-hit-speaker">{speaker}</span>
        <span className="stella-search-hit-aside">
          <span className="stella-search-hit-time">
            {formatDaySeparator(entry.timestamp, locale)}{" "}
            {formatClockTime(entry.timestamp, locale)}
          </span>
          {jumpingThis && (
            <span className="stella-search-hit-status">
              {t("chat.stella.search.jumping")}
            </span>
          )}
        </span>
      </span>
      <span className="fold-text" ref={foldRef} data-open={expanded}>
        <span className="fold-text-inner" ref={innerRef}>
          <span className="stella-search-hit-text">{body}</span>
        </span>
      </span>
    </button>
  );
}
