import { describeFailure } from "./github-errors.js";
import { fileShares, isIgnoredPath, prShares } from "./relevance.js";

const API = "https://api.github.com";
const MAX_FILES = 100;
const HISTORY_DEPTH = 50;
const CONCURRENCY = 4;
const memoryCache = new Map();

// Streaming analysis over a port, so the page can show each file as soon as it is done:
//   -> { owner, repo, number, force }
//   <- { type: "start", author, files, viewed, requested }
//                                                  every file; analyzable ones are "pending";
//                                                  viewed = { path: bool } when a token allows it;
//                                                  requested = logins with a pending review request
//   <- { type: "file", file, top, done, total }    one per analyzed file, largest change first
//   <- { type: "done", top } | { type: "error", error }
// Closing the port (navigation, refresh) stops the remaining requests.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "review-link:analyze") {
    return;
  }
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
  });
  const emit = (message) => {
    if (!closed) port.postMessage(message);
  };
  port.onMessage.addListener((request) => {
    streamPullRequest(request, emit, () => closed).catch((error) => emit({ type: "error", error: toWireError(error) }));
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "review-link:open-options") {
    chrome.runtime.openOptionsPage();
  }
  // -> { owner, repo, number, login }
  // <- { ok: true, requested: [login] } | { ok: false, error }
  if (message?.type === "review-link:request-review") {
    requestReview(message).then(
      (requested) => sendResponse({ ok: true, requested }),
      (error) => sendResponse({ ok: false, error: toWireError(error) })
    );
    return true;
  }
  return false;
});

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

async function streamPullRequest({ owner, repo, number, force = false }, emit, isClosed) {
  const key = `${owner}/${repo}#${number}`;
  const [pr, files, viewed] = await Promise.all([
    // fresh: GitHub sends max-age=60, so a cached copy can miss a review request made a moment ago.
    github(`/repos/${owner}/${repo}/pulls/${number}`, { fresh: true }),
    listFiles(owner, repo, number),
    viewedStates(owner, repo, number),
  ]);
  const cacheKey = `${key}@${pr.base.sha}..${pr.head.sha}`;
  if (force) {
    memoryCache.delete(cacheKey);
  }
  const requested = requestedLogins(pr);
  const cached = memoryCache.get(cacheKey);
  if (cached) {
    emit({ type: "start", author: cached.author, files: cached.files, viewed, requested });
    emit({ type: "done", top: cached.top });
    return;
  }

  const author = pr.user?.login;
  const exclude = author ? [author] : [];
  const ranked = files.filter((file) => !isIgnoredPath(file.filename)).sort((a, b) => b.changes - a.changes);
  const analyzed = new Set(ranked.slice(0, MAX_FILES).map((file) => file.filename));
  const results = files.map((file) => ({
    path: file.filename,
    changes: file.changes,
    shares: [],
    status: isIgnoredPath(file.filename) ? "ignored" : analyzed.has(file.filename) ? "pending" : "skipped",
  }));
  emit({ type: "start", author, files: results, viewed, requested });

  const order = results
    .map((file, index) => index)
    .filter((index) => results[index].status === "pending")
    .sort((a, b) => results[b].changes - results[a].changes);
  let done = 0;
  await mapLimit(order, CONCURRENCY, isClosed, async (index) => {
    const file = files[index];
    const historyPath = file.status === "renamed" && file.previous_filename ? file.previous_filename : file.filename;
    const commits = await history(owner, repo, pr.base.sha, historyPath);
    const shares = fileShares(commits, { exclude });
    results[index] = { ...results[index], shares, status: shares.length ? "ok" : "no-history" };
    done += 1;
    emit({ type: "file", file: results[index], top: prShares(results), done, total: order.length });
  });
  if (isClosed()) {
    return;
  }

  const data = { author, baseSha: pr.base.sha, top: prShares(results), files: results };
  memoryCache.set(cacheKey, data);
  emit({ type: "done", top: data.top });
}

function requestedLogins(pr) {
  return (pr.requested_reviewers || []).map((user) => user.login).filter(Boolean);
}

// Asks GitHub to request a review from `login`. Writing needs a token with
// Pull requests read and write access; without one the request cannot be made at all.
async function requestReview({ owner, repo, number, login }) {
  const { githubToken } = await chrome.storage.local.get("githubToken");
  if (!githubToken) {
    throw new ReviewLinkError("error.requestNeedsAuth");
  }
  try {
    const pr = await github(`/repos/${owner}/${repo}/pulls/${number}/requested_reviewers`, {
      method: "POST",
      body: { reviewers: [login] },
    });
    return requestedLogins(pr);
  } catch (error) {
    // A read-only token gets 403 (or 404 on private repositories) here.
    if (error.code === "error.forbiddenToken" || error.code === "error.notFoundToken") {
      throw new ReviewLinkError("error.requestForbidden", { detail: error.params.detail || "" });
    }
    // 422: GitHub refused this reviewer, e.g. not a collaborator on the repository.
    if (error.code === "error.http" && error.params.status === 422) {
      throw new ReviewLinkError("error.requestRejected", { login, detail: error.params.detail });
    }
    throw error;
  }
}

async function listFiles(owner, repo, number) {
  const files = [];
  for (let page = 1; page <= 30; page += 1) {
    const batch = await github(`/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`, { fresh: true });
    files.push(...batch);
    if (batch.length < 100) {
      break;
    }
  }
  return files;
}

// The signed-in reviewer's "Viewed" checkboxes, keyed by path. Only GraphQL exposes them, and
// GraphQL needs a token. Best effort: any failure returns {} and the page reads the checkboxes
// it has rendered instead. DISMISSED (viewed, then changed again) shows unchecked on GitHub.
async function viewedStates(owner, repo, number) {
  const { githubToken } = await chrome.storage.local.get("githubToken");
  if (!githubToken) {
    return {};
  }
  const query = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } }
      }
    }
  }`;
  const viewed = {};
  try {
    let after = null;
    for (let page = 0; page < 30; page += 1) {
      const response = await fetch(`${API}/graphql`, {
        method: "POST",
        headers: { Authorization: `Bearer ${githubToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables: { owner, repo, number, after } }),
      });
      const files = response.ok ? (await response.json())?.data?.repository?.pullRequest?.files : null;
      if (!files) {
        break;
      }
      for (const node of files.nodes || []) {
        viewed[node.path] = node.viewerViewedState === "VIEWED";
      }
      if (!files.pageInfo?.hasNextPage) {
        break;
      }
      after = files.pageInfo.endCursor;
    }
  } catch {
    // Viewed state is optional; analysis goes on without it.
  }
  return viewed;
}

async function history(owner, repo, sha, path) {
  const storageKey = `history:${owner}/${repo}@${sha}:${path}`;
  const stored = await chrome.storage.session.get(storageKey);
  if (stored[storageKey]) {
    return stored[storageKey];
  }
  const query = new URLSearchParams({ sha, path, per_page: String(HISTORY_DEPTH) });
  const commits = await github(`/repos/${owner}/${repo}/commits?${query}`);
  // Keep only the fields scoring needs; session storage is limited.
  const slim = commits.map((item) => ({
    author: item.author ? { login: item.author.login, type: item.author.type } : null,
    commit: { committer: { date: item.commit?.committer?.date } },
  }));
  await chrome.storage.session.set({ [storageKey]: slim }).catch(() => {});
  return slim;
}

// fresh: revalidate with GitHub instead of using the browser's HTTP cache. An unchanged
// resource comes back as a cheap 304.
async function github(path, { method = "GET", body, fresh = false } = {}) {
  const { githubToken } = await chrome.storage.local.get("githubToken");
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  const init = { method, headers };
  if (fresh) {
    init.cache = "no-cache";
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${API}${path}`, init);
  if (response.ok) {
    return response.json();
  }
  const text = await response.text().catch(() => "");
  const { code, params } = describeFailure({
    status: response.status,
    headers: response.headers,
    body: text,
    hasToken: Boolean(githubToken),
  });
  throw new ReviewLinkError(code, params);
}

// Carries a message key so the page can show it in the user's language.
class ReviewLinkError extends Error {
  constructor(code, params = {}) {
    super(code);
    this.code = code;
    this.params = params;
  }
}

function toWireError(error) {
  if (error instanceof ReviewLinkError) {
    return { code: error.code, params: error.params };
  }
  return { code: "error.unknown", params: { message: error?.message || String(error) } };
}

// Runs fn over items with at most `limit` in flight. Stops starting new items once
// `shouldStop()` is true or any item fails; rejects with the first failure.
async function mapLimit(items, limit, shouldStop, fn) {
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed && !shouldStop()) {
      const item = items[next];
      next += 1;
      try {
        await fn(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
}
