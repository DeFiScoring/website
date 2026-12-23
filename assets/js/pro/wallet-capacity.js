// Pure transition for the Worker plan contract and the usage rehearsal.
export function walletCapacity({ linked, watched, scheduled }, limits, selection = null) {
  const { linked: linkedLimit, watched: watchedLimit } = limits;
  const needsSelection = linked.length > linkedLimit;
  if (needsSelection) {
    if (!Array.isArray(selection)) return { ok: false, code: "selection_required", keep: linkedLimit, have: linked.length };
    if (selection.length !== linkedLimit || new Set(selection).size !== selection.length || !selection.every((id) => linked.includes(id))) {
      return { ok: false, code: "invalid_selection", keep: linkedLimit };
    }
  }
  const activeLinked = needsSelection ? [...selection] : [...linked];
  const activeWatched = watched.slice(0, watchedLimit);
  const linkedIds = new Set(activeLinked);
  const watchedIds = new Set(activeWatched);
  const keepsSchedule = (entry) => {
    if (entry.scope === "linked") return linkedIds.has(entry.wallet);
    if (entry.scope === "watched") return watchedIds.has(entry.wallet);
    // A schedule with no recorded scope can keep running only if every
    // membership it could refer to is retained.
    return (linkedIds.has(entry.wallet) || watchedIds.has(entry.wallet))
      && (!linked.includes(entry.wallet) || linkedIds.has(entry.wallet))
      && (!watched.includes(entry.wallet) || watchedIds.has(entry.wallet));
  };
  return {
    ok: true,
    linked: { active: activeLinked, inactive_history_kept: linked.filter((id) => !linkedIds.has(id)) },
    watched: { active: activeWatched, paused_history_kept: watched.slice(watchedLimit) },
    scheduled: scheduled.map((entry) => ({ ...entry, state: entry.state === "active" && !keepsSchedule(entry) ? "paused_over_capacity" : entry.state })),
    deleted: [],
  };
}
