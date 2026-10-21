// Local persistence for workspace preferences (theme, accent, density, motion,
// sidebar, last route). Replaces the Claude Design host-edit scaffold from the
// prototype — here the in-app Settings page is the source of truth and choices
// persist to localStorage. Loaded as a plain script before the Babel app scripts.
(function () {
  const KEY = "steward.workspace.prefs";

  function load(defaults) {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
      return { ...defaults, ...(saved && typeof saved === "object" ? saved : {}) };
    } catch {
      return { ...defaults };
    }
  }

  function save(values) {
    try {
      localStorage.setItem(KEY, JSON.stringify(values));
    } catch {
      /* storage unavailable (private mode) — keep working in-memory */
    }
  }

  // Same signature as the prototype's useTweaks: setTweak('key', value) or
  // setTweak({ key: value, ... }).
  function useTweaks(defaults) {
    const [values, setValues] = React.useState(() => load(defaults));
    const setTweak = React.useCallback((keyOrEdits, val) => {
      setValues((prev) => {
        const edits = typeof keyOrEdits === "object" && keyOrEdits !== null
          ? keyOrEdits
          : { [keyOrEdits]: val };
        const next = { ...prev, ...edits };
        save(next);
        return next;
      });
    }, []);
    return [values, setTweak];
  }

  window.STEWARD_PREFS_KEY = KEY;
  window.loadPrefs = load;
  window.savePrefs = save;
  window.useTweaks = useTweaks;
})();
