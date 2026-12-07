// Shared by the content script and the options page (loaded as a classic script).
// Two monochrome palettes in WebEcho's layout style.
(() => {
  const THEMES = {
    dark: {
      scheme: "dark",
      panelBg: "rgba(14, 14, 16, 0.94)",
      text: "#f5f5f5",
      muted: "#b4b4b4",
      accent: "#e8e8e8",
      border: "#4a4a4a",
      buttonBg: "#262626",
      primaryStart: "#5a5a5a",
      primaryEnd: "#2a2a2a",
      inputBg: "rgba(255, 255, 255, 0.08)",
      hoverBg: "rgba(255, 255, 255, 0.1)",
      bubbleBorder: "rgba(255, 255, 255, 0.45)",
      bubbleText: "#ffffff",
      activeBg: "rgba(255, 255, 255, 0.14)",
      activeBorder: "rgba(255, 255, 255, 0.55)",
      pageStart: "#2a2a2a",
      pageEnd: "#0a0a0a",
    },
    light: {
      scheme: "light",
      panelBg: "rgba(255, 255, 255, 0.96)",
      text: "#1a1a1a",
      muted: "#5c5c5c",
      accent: "#111111",
      border: "#d0d0d0",
      buttonBg: "#f2f2f2",
      primaryStart: "#bdbdbd",
      primaryEnd: "#e6e6e6",
      inputBg: "rgba(0, 0, 0, 0.05)",
      hoverBg: "rgba(0, 0, 0, 0.06)",
      bubbleBorder: "rgba(0, 0, 0, 0.35)",
      bubbleText: "#111111",
      activeBg: "rgba(0, 0, 0, 0.07)",
      activeBorder: "rgba(0, 0, 0, 0.45)",
      pageStart: "#ffffff",
      pageEnd: "#e8e8e8",
    },
  };

  const THEME_LABELS = {
    dark: { en: "Black", zh: "黑色" },
    light: { en: "White", zh: "白色" },
  };

  const LANGUAGES = [
    { id: "zh", label: "中文" },
    { id: "en", label: "English" },
  ];

  const MESSAGES = {
    zh: {
      refresh: "刷新",
      dragHint: "单击标题栏收起，拖动可移动面板",
      expandHint: "单击展开 Review Link，拖动可移动",
      resizeHint: "拖动调整面板大小，双击恢复默认大小和位置",
      viewedCount: "已看 {done}/{total}",
      personViewed: "@{login} 相关文件已看 {done}/{total}",
      markViewed: "标记为已看（同步 GitHub 的 Viewed）",
      unmarkViewed: "取消已看（同步 GitHub 的 Viewed）",
      settings: "设置",
      loading: "正在分析修改历史…",
      loadingProgress: "正在分析 {done}/{total} 个文件…",
      subtitleIdle: "按文件修改历史估算相关度",
      subtitle: "按修改历史估算",
      subtitleAuthor: "按修改历史估算 · 已排除作者 @{author}",
      topTitle: "变更相关度 Top 5",
      noHistory: "没有可用的修改历史。",
      filesTitle: "文件锚点 ({count})",
      focusFilesTitle: "@{login} 相关的文件 ({count})",
      focusPerson: "只高亮 @{login} 相关的文件",
      unfocus: "取消聚焦",
      request: "Request",
      requested: "Requested",
      requestHint: "在 GitHub 上请 @{login} review 这个 PR",
      requestedHint: "已请 @{login} review，等待回复",
      "error.requestNeedsAuth": "Request 按钮需要 GitHub token：请在设置里填一个对目标仓库有 Pull requests 读写权限的 token。",
      "error.requestForbidden": "GitHub 拒绝了评审请求。token 需要目标仓库的 Pull requests 读写权限。GitHub：{detail}",
      "error.requestRejected": "GitHub 不接受向 @{login} 请求评审，通常是因为他不是这个仓库的协作者。GitHub：{detail}",
      others: "其他 {percent}",
      badgeTitle: "Review Link：按修改历史估算的相关度",
      "status.ignored": "已忽略：锁文件或生成文件",
      "status.no-history": "新文件，暂无修改历史",
      "status.skipped": "文件过多，未分析",
      "status.pending": "分析中…",
      "status.stopped": "分析中断，未完成",
      "error.rateLimit": "GitHub API 额度已用完，{time} 恢复。",
      "error.rateLimitNoToken": "GitHub API 额度已用完，{time} 恢复。在设置里填 token 可提高额度。",
      "error.notFound": "找不到这个 PR。私有仓库需要在设置里填 GitHub token。",
      "error.badToken": "GitHub token 无效或已过期，请在设置里更新。",
      "error.http": "GitHub API 返回 {status}：{detail}",
      "error.secondaryRateLimit": "请求太频繁，被 GitHub 暂时限制了。请等 {seconds} 秒后点「刷新」。",
      "error.sso": "这个组织开启了 SSO，token 还没有授权给它。请在 GitHub 的 token 设置里为该组织授权。GitHub：{detail}",
      "error.forbidden": "GitHub 拒绝了请求（403）。GitHub：{detail}",
      "error.forbiddenToken": "GitHub 拒绝了这个 token（403）。常见原因：组织还没批准这个 token、组织禁止 fine-grained token，或 token 没勾选这个仓库。GitHub：{detail}",
      "error.notFoundToken": "找不到这个 PR。请确认 token 的 Resource owner 是仓库所属的账号或组织，并且勾选了这个仓库。",
      "error.unknown": "分析失败：{message}",
      "error.disconnected": "与插件后台的连接断开了，请点「刷新」重试。",
      optionsTitle: "Review Link 设置",
      appearance: "外观",
      language: "语言",
      theme: "主题",
      tokenLabel: "GitHub token",
      tokenHelp:
        "不填 token 时只能读公开仓库，每小时约 60 次请求，大一点的 PR 会很快用完。建议用 fine-grained token，只给目标仓库的 Contents 和 Pull requests 只读权限；要用 Request 按钮，Pull requests 需要改成读写。token 只保存在本机浏览器里。",
      save: "保存",
      clear: "清除",
      saved: "已保存。",
      savedEmpty: "已保存，未设置 token。",
      cleared: "已清除。",
    },

    en: {
      refresh: "Refresh",
      dragHint: "Click the title bar to collapse. Drag to move the panel.",
      expandHint: "Click to open Review Link. Drag to move it.",
      resizeHint: "Drag to resize. Double-click to restore the default size and position.",
      viewedCount: "{done}/{total} viewed",
      personViewed: "@{login}: {done} of {total} related files viewed",
      markViewed: "Mark as viewed (syncs GitHub's Viewed checkbox)",
      unmarkViewed: "Mark as not viewed (syncs GitHub's Viewed checkbox)",
      settings: "Settings",
      loading: "Analyzing change history…",
      loadingProgress: "Analyzing {done} of {total} files…",
      subtitleIdle: "Relevance from each file's change history",
      subtitle: "Estimated from change history",
      subtitleAuthor: "From change history · author @{author} excluded",
      topTitle: "Top 5 by change relevance",
      noHistory: "No usable change history.",
      filesTitle: "File anchors ({count})",
      focusFilesTitle: "Files related to @{login} ({count})",
      focusPerson: "Highlight files related to @{login}",
      unfocus: "Clear focus",
      request: "Request",
      requested: "Requested",
      requestHint: "Request a review from @{login} on GitHub",
      requestedHint: "Review requested from @{login}, waiting for it",
      "error.requestNeedsAuth": "Requesting a review needs a GitHub token. Add one in Settings with Pull requests read and write access to this repository.",
      "error.requestForbidden": "GitHub refused the review request. The token needs Pull requests read and write access to this repository. GitHub: {detail}",
      "error.requestRejected": "GitHub would not request a review from @{login}, usually because they are not a collaborator on this repository. GitHub: {detail}",
      others: "Others {percent}",
      badgeTitle: "Review Link: relevance estimated from change history",
      "status.ignored": "Ignored: lock or generated file",
      "status.no-history": "New file, no history yet",
      "status.skipped": "Too many files, not analyzed",
      "status.pending": "Analyzing…",
      "status.stopped": "Stopped before this file",
      "error.rateLimit": "GitHub API rate limit reached. Resets at {time}.",
      "error.rateLimitNoToken": "GitHub API rate limit reached. Resets at {time}. Add a token in Settings for a higher limit.",
      "error.notFound": "Pull request not found. Private repositories need a GitHub token in Settings.",
      "error.badToken": "The GitHub token is invalid or expired. Update it in Settings.",
      "error.http": "GitHub API returned {status}: {detail}",
      "error.secondaryRateLimit": "GitHub is limiting requests for a moment. Wait {seconds} seconds, then click Refresh.",
      "error.sso": "This organization uses SSO and the token is not authorized for it. Authorize it for the organization in your GitHub token settings. GitHub: {detail}",
      "error.forbidden": "GitHub refused the request (403). GitHub: {detail}",
      "error.forbiddenToken": "GitHub refused this token (403). Common causes: the organization has not approved it, the organization blocks fine-grained tokens, or the token does not include this repository. GitHub: {detail}",
      "error.notFoundToken": "Pull request not found. Check that the token's resource owner is the account or organization that owns the repository, and that the repository is selected.",
      "error.unknown": "Analysis failed: {message}",
      "error.disconnected": "Lost the connection to the extension. Click Refresh to try again.",
      optionsTitle: "Review Link settings",
      appearance: "Appearance",
      language: "Language",
      theme: "Theme",
      tokenLabel: "GitHub token",
      tokenHelp:
        "Without a token only public repositories work, at about 60 requests per hour, which a large PR uses up quickly. Use a fine-grained token with read-only Contents and Pull requests access to the repositories you review. The Request button needs Pull requests read and write access. The token is stored only in this browser.",
      save: "Save",
      clear: "Clear",
      saved: "Saved.",
      savedEmpty: "Saved without a token.",
      cleared: "Cleared.",
    },
  };

  const DEFAULTS = {
    themeId: "dark",
    languageId: /^zh\b/i.test(navigator.language || "") ? "zh" : "en",
  };

  function normalize(stored = {}) {
    return {
      themeId: THEMES[stored.themeId] ? stored.themeId : DEFAULTS.themeId,
      languageId: MESSAGES[stored.languageId] ? stored.languageId : DEFAULTS.languageId,
    };
  }

  async function load() {
    return normalize(await chrome.storage.sync.get(["themeId", "languageId"]));
  }

  function translator(languageId) {
    const table = MESSAGES[languageId] || MESSAGES.en;
    return (key, params = {}) =>
      (table[key] ?? MESSAGES.en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ""));
  }

  // Exposes the palette as --rl-* custom properties on `target`.
  function applyTheme(target, themeId) {
    const theme = THEMES[themeId] || THEMES[DEFAULTS.themeId];
    for (const [name, value] of Object.entries(theme)) {
      target.style.setProperty(`--rl-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, value);
    }
  }

  globalThis.ReviewLinkSettings = { THEMES, THEME_LABELS, LANGUAGES, load, normalize, translator, applyTheme };
})();
