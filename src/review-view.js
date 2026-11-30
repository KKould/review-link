// Pure helpers for the content script (loaded as a classic script, tested in Node).
(() => {
  const FOCUS_MIN_SHARE = 0.2;

  // For each path, the shortest trailing part (at least "parent/name") that no other path in
  // the PR ends with, so two "src/lib.rs" files never get the same label.
  function uniqueLabels(paths) {
    const parts = new Map(paths.map((path) => [path, path.split("/")]));
    const labels = new Map();
    for (const path of paths) {
      const own = parts.get(path);
      let depth = Math.min(2, own.length);
      while (depth < own.length && paths.some((other) => other !== path && endsWith(parts.get(other), own, depth))) {
        depth += 1;
      }
      const name = own[own.length - 1];
      const dirParts = own.slice(own.length - depth, -1);
      const dir = dirParts.length ? `${depth < own.length ? "…/" : ""}${dirParts.join("/")}/` : "";
      labels.set(path, { dir, name });
    }
    return labels;
  }

  function endsWith(other, own, depth) {
    if (other.length < depth) {
      return false;
    }
    for (let i = 1; i <= depth; i += 1) {
      if (other[other.length - i] !== own[own.length - i]) {
        return false;
      }
    }
    return true;
  }

  function shareOf(file, login) {
    return file.shares?.find((person) => person.login === login)?.share || 0;
  }

  // A file belongs to a person when they lead it or hold at least 20% of its history.
  function isFocusFile(file, login) {
    return file.shares?.[0]?.login === login || shareOf(file, login) >= FOCUS_MIN_SHARE;
  }

  // GitHub-style "x / y files viewed" over `files`.
  function viewedStats(files, viewed) {
    const done = files.filter((file) => viewed.get(file.path) === true).length;
    return { done, total: files.length };
  }

  globalThis.ReviewLinkView = { uniqueLabels, isFocusFile, shareOf, viewedStats };
})();
