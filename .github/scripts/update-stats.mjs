import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';
const PRIMARY_LOGIN = (process.env.PRIMARY_LOGIN || 'luunox').trim();

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatNumber(n) {
  return new Intl.NumberFormat('en-US').format(n);
}

function formatCompact(n) {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return formatNumber(n);
}

function formatShortDate(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function addDaysUTC(isoDate, delta) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

async function graphqlRequest(token, query, variables = {}) {
  const res = await fetch(GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'luunox-profile-stats-action',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    const msgs = json.errors.map((e) => e.message).join('; ');
    throw new Error(`GitHub GraphQL error: ${msgs}`);
  }
  return json.data;
}

async function graphqlRequestAllowPartial(token, query, variables = {}) {
  const res = await fetch(GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'luunox-profile-stats-action',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  const json = await res.json();
  if (!json.data && json.errors?.length) {
    const msgs = json.errors.map((e) => e.message).join('; ');
    throw new Error(`GitHub GraphQL error: ${msgs}`);
  }
  return json.data;
}

const VIEWER_PROFILE_QUERY = `
  query {
    viewer {
      login
      createdAt
      repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
        nodes {
          stargazerCount
        }
      }
      repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, PULL_REQUEST_REVIEW]) {
        totalCount
      }
    }
  }
`;

const USER_PROFILE_QUERY = `
  query($login: String!) {
    user(login: $login) {
      login
      createdAt
      repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
        nodes {
          stargazerCount
        }
      }
      repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, PULL_REQUEST_REVIEW]) {
        totalCount
      }
    }
  }
`;

const VIEWER_LANGUAGES_QUERY = `
  query($after: String) {
    viewer {
      repositories(
        first: 100
        after: $after
        ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
        isFork: false
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          nameWithOwner
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
                color
              }
            }
          }
        }
      }
    }
  }
`;

const USER_LANGUAGES_QUERY = `
  query($login: String!, $after: String) {
    user(login: $login) {
      repositories(
        first: 100
        after: $after
        ownerAffiliations: OWNER
        isFork: false
        privacy: PUBLIC
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          nameWithOwner
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
                color
              }
            }
          }
        }
      }
    }
  }
`;

const VIEWER_YEAR_QUERY = `
  query($from: DateTime!, $to: DateTime!) {
    viewer {
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
        restrictedContributionsCount
        totalPullRequestContributions
        totalIssueContributions
        totalPullRequestReviewContributions
        totalRepositoryContributions
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }
    }
  }
`;

const USER_YEAR_QUERY = `
  query($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
        restrictedContributionsCount
        totalPullRequestContributions
        totalIssueContributions
        totalPullRequestReviewContributions
        totalRepositoryContributions
        contributionCalendar {
          weeks {
            contributionDays {
              date
              contributionCount
            }
          }
        }
      }
    }
  }
`;

async function collectAccountStats(source) {
  const profileData =
    source.mode === 'viewer'
      ? (await graphqlRequest(source.token, VIEWER_PROFILE_QUERY)).viewer
      : (await graphqlRequest(source.token, USER_PROFILE_QUERY, { login: source.login })).user;

  if (!profileData) {
    throw new Error(`Could not resolve GitHub profile for mode=${source.mode}`);
  }

  const startYear = new Date(profileData.createdAt).getUTCFullYear();
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const nowIso = now.toISOString();

  let commits = 0;
  let restricted = 0;
  let prs = 0;
  let issues = 0;
  let reviews = 0;
  const daily = new Map();

  for (let year = startYear; year <= currentYear; year += 1) {
    const from = `${year}-01-01T00:00:00Z`;
    const yearEnd = `${year}-12-31T23:59:59Z`;
    const to = year === currentYear && nowIso < yearEnd ? nowIso : yearEnd;

    const yearData =
      source.mode === 'viewer'
        ? (await graphqlRequest(source.token, VIEWER_YEAR_QUERY, { from, to })).viewer
        : (await graphqlRequest(source.token, USER_YEAR_QUERY, { login: profileData.login, from, to })).user;

    const cc = yearData?.contributionsCollection;
    if (!cc) continue;

    commits += cc.totalCommitContributions || 0;
    restricted += cc.restrictedContributionsCount || 0;
    prs += cc.totalPullRequestContributions || 0;
    issues += cc.totalIssueContributions || 0;
    reviews += cc.totalPullRequestReviewContributions || 0;

    for (const week of cc.contributionCalendar?.weeks || []) {
      for (const day of week.contributionDays || []) {
        if (!day?.date) continue;
        daily.set(day.date, (daily.get(day.date) || 0) + (day.contributionCount || 0));
      }
    }
  }

  const stars = (profileData.repositories?.nodes || []).reduce(
    (sum, repo) => sum + (repo?.stargazerCount || 0),
    0,
  );

  const repoLanguages = [];
  let after = null;
  for (let page = 0; page < 3; page += 1) {
    try {
      const langData =
        source.mode === 'viewer'
          ? (await graphqlRequestAllowPartial(source.token, VIEWER_LANGUAGES_QUERY, { after }))?.viewer
          : (await graphqlRequestAllowPartial(source.token, USER_LANGUAGES_QUERY, { login: profileData.login, after }))?.user;
      const conn = langData?.repositories;
      if (!conn) break;
      for (const repo of conn.nodes || []) {
        if (!repo?.nameWithOwner) continue;
        repoLanguages.push({
          nameWithOwner: repo.nameWithOwner,
          edges: repo.languages?.edges || [],
        });
      }
      if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
      after = conn.pageInfo.endCursor;
    } catch {
      break;
    }
  }

  return {
    login: profileData.login,
    commits: commits + restricted,
    hasPrivate: restricted > 0 || source.mode === 'viewer',
    prs,
    issues,
    reviews,
    contributedRepos: profileData.repositoriesContributedTo?.totalCount || 0,
    stars,
    daily,
    repoLanguages,
  };
}

function computeStreaks(dailyMap) {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = addDaysUTC(today, -1);

  let totalContributions = 0;
  let firstContributionDate = null;

  for (const [date, count] of dailyMap.entries()) {
    totalContributions += count;
    if (count > 0 && (!firstContributionDate || date < firstContributionDate)) {
      firstContributionDate = date;
    }
  }

  if (!firstContributionDate) {
    return {
      totalContributions: 0,
      firstContributionDate: today,
      currentStreak: { length: 0, start: today, end: today },
      longestStreak: { length: 0, start: today, end: today },
    };
  }

  let longest = { length: 0, start: firstContributionDate, end: firstContributionDate };
  let runLength = 0;
  let runStart = firstContributionDate;

  let cursor = firstContributionDate;
  while (cursor <= today) {
    const count = dailyMap.get(cursor) || 0;
    if (count > 0) {
      if (runLength === 0) runStart = cursor;
      runLength += 1;
      if (runLength >= longest.length) {
        longest = { length: runLength, start: runStart, end: cursor };
      }
    } else {
      runLength = 0;
    }
    cursor = addDaysUTC(cursor, 1);
  }

  let current = { length: 0, start: today, end: today };
  const anchor = (dailyMap.get(today) || 0) > 0 ? today : (dailyMap.get(yesterday) || 0) > 0 ? yesterday : null;

  if (anchor) {
    let curLen = 0;
    let curStart = anchor;
    let back = anchor;
    while (back >= firstContributionDate && (dailyMap.get(back) || 0) > 0) {
      curLen += 1;
      curStart = back;
      back = addDaysUTC(back, -1);
    }
    current = { length: curLen, start: curStart, end: anchor };
  }

  return {
    totalContributions,
    firstContributionDate,
    currentStreak: current,
    longestStreak: longest,
  };
}

function renderStatsSvg(agg, accountCount, includesPrivate) {
  const today = new Date().toISOString().slice(0, 10);
  const title = `${PRIMARY_LOGIN} · GitHub Stats`;
  const footer =
    accountCount > 1
      ? `${accountCount} cuentas (incl. privado) · ${today}`
      : includesPrivate
        ? `1 cuenta (incl. privado) · ${today}`
        : `1 cuenta (público) · ${today}`;

  const rows = [
    { label: 'Total Commits', value: formatNumber(agg.commits), icon: 'commit' },
    { label: 'Total PRs', value: formatNumber(agg.prs), icon: 'pr' },
    { label: 'Total Issues', value: formatNumber(agg.issues), icon: 'issue' },
    { label: 'Contributed to', value: formatNumber(agg.contributedRepos), icon: 'repo' },
    { label: 'Total Stars', value: formatNumber(agg.stars), icon: 'star' },
  ];

  const icons = {
    commit: `<circle cx="8" cy="8" r="2.5" fill="none" stroke="#fe428e" stroke-width="1.6"/><line x1="2" y1="8" x2="5.5" y2="8" stroke="#fe428e" stroke-width="1.6" stroke-linecap="round"/><line x1="10.5" y1="8" x2="14" y2="8" stroke="#fe428e" stroke-width="1.6" stroke-linecap="round"/>`,
    pr: `<circle cx="4.5" cy="4" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="4.5" cy="12" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="11.5" cy="12" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><line x1="4.5" y1="5.8" x2="4.5" y2="10.2" stroke="#fe428e" stroke-width="1.5"/><path d="M6.3 4h3.2a2 2 0 0 1 2 2v4.2" fill="none" stroke="#fe428e" stroke-width="1.5"/>`,
    issue: `<circle cx="8" cy="8" r="5.5" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="8" cy="8" r="1.3" fill="#fe428e"/>`,
    repo: `<rect x="3" y="2.5" width="10" height="11" rx="1.5" fill="none" stroke="#fe428e" stroke-width="1.5"/><line x1="3" y1="10.5" x2="13" y2="10.5" stroke="#fe428e" stroke-width="1.4"/>`,
    star: `<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6z" fill="none" stroke="#fe428e" stroke-width="1.4" stroke-linejoin="round"/>`,
  };

  const rowsSvg = rows
    .map((row, idx) => {
      const y = 60 + idx * 24;
      return `
  <g transform="translate(25, ${y})">
    <g transform="translate(0, -12)">${icons[row.icon]}</g>
    <text x="24" y="0" class="label">${escapeXml(row.label)}:</text>
    <text x="215" y="0" class="value" text-anchor="end">${escapeXml(row.value)}</text>
  </g>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="511" height="203" viewBox="-8 -4 511 203" role="img" aria-label="${escapeXml(title)}">
  <style>
    .title { font: 700 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .label { font: 600 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .value { font: 700 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-val { font: 700 22px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-sub { font: 600 10.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .footer { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
  </style>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="#141321" stroke="#2b2847"/>
  <text x="25" y="34" class="title">${escapeXml(title)}</text>
  ${rowsSvg}
  <g transform="translate(382, 100)">
    <circle cx="0" cy="0" r="44" fill="none" stroke="#2b2847" stroke-width="7"/>
    <circle cx="0" cy="0" r="44" fill="none" stroke="#fe428e" stroke-width="7" stroke-dasharray="220 276" stroke-linecap="round" transform="rotate(-90)"/>
    <text x="0" y="4" class="ring-val" text-anchor="middle">${escapeXml(formatCompact(agg.totalContributions))}</text>
    <text x="0" y="20" class="ring-sub" text-anchor="middle">Contribuciones</text>
  </g>
  <text x="475" y="182" class="footer" text-anchor="end">${escapeXml(footer)}</text>
</svg>
`;
}

function renderStreakSvg(streaks) {
  const totalRange = `${formatShortDate(streaks.firstContributionDate)} - Present`;
  const currentRange =
    streaks.currentStreak.length > 0
      ? `${formatShortDate(streaks.currentStreak.start)} - ${formatShortDate(streaks.currentStreak.end)}`
      : 'Sin racha activa';
  const longestRange =
    streaks.longestStreak.length > 0
      ? `${formatShortDate(streaks.longestStreak.start)} - ${formatShortDate(streaks.longestStreak.end)}`
      : 'Sin contribuciones';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="511" height="203" viewBox="-8 -4 511 203" role="img" aria-label="GitHub Contribution Streak">
  <style>
    .num { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #ffffff; }
    .num-accent { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .heading { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #9e9e9e; }
    .heading-accent { font: 700 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .range { font: 400 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b949e; }
  </style>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="#151515" stroke="#30363d"/>
  <line x1="165" y1="28" x2="165" y2="167" stroke="#30363d" stroke-width="1"/>
  <line x1="330" y1="28" x2="330" y2="167" stroke="#30363d" stroke-width="1"/>

  <g transform="translate(82.5, 0)">
    <text x="0" y="78" class="num" text-anchor="middle">${escapeXml(formatNumber(streaks.totalContributions))}</text>
    <text x="0" y="108" class="heading" text-anchor="middle">Total Contributions</text>
    <text x="0" y="132" class="range" text-anchor="middle">${escapeXml(totalRange)}</text>
  </g>

  <g transform="translate(247.5, 0)">
    <circle cx="0" cy="70" r="38" fill="none" stroke="#fb8c00" stroke-width="4.5"/>
    <circle cx="0" cy="32" r="10" fill="#151515"/>
    <path d="M0 22c2.5 3.4 5 5.4 5 8.5a5 5 0 1 1-10 0c0-2.1 1-4 2.4-5.4.2 1.4 1.1 2.2 2 2.4-.5-1.9-.2-3.7.6-5.5z" fill="#fb8c00"/>
    <text x="0" y="80" class="num-accent" text-anchor="middle">${escapeXml(formatNumber(streaks.currentStreak.length))}</text>
    <text x="0" y="132" class="heading-accent" text-anchor="middle">Current Streak</text>
    <text x="0" y="154" class="range" text-anchor="middle">${escapeXml(currentRange)}</text>
  </g>

  <g transform="translate(412.5, 0)">
    <text x="0" y="78" class="num" text-anchor="middle">${escapeXml(formatNumber(streaks.longestStreak.length))}</text>
    <text x="0" y="108" class="heading" text-anchor="middle">Longest Streak</text>
    <text x="0" y="132" class="range" text-anchor="middle">${escapeXml(longestRange)}</text>
  </g>
</svg>
`;
}

function renderTopLangsSvg(topLangs, accountCount, includesPrivate) {
  const today = new Date().toISOString().slice(0, 10);
  const footer =
    accountCount > 1
      ? `${accountCount} cuentas (incl. privado) · ${today}`
      : includesPrivate
        ? `1 cuenta (incl. privado) · ${today}`
        : `1 cuenta (público) · ${today}`;

  const barX = 25;
  const barY = 50;
  const barWidth = 445;
  const barHeight = 10;

  const displayed = topLangs.slice(0, 8);
  const totalBytes = displayed.reduce((sum, lang) => sum + lang.size, 0);

  let barSegments = '';
  let legendItems = '';

  if (displayed.length > 0 && totalBytes > 0) {
    let offsetX = barX;
    barSegments = displayed
      .map((lang, idx) => {
        const isLast = idx === displayed.length - 1;
        const segW = isLast
          ? Math.max(0, barX + barWidth - offsetX)
          : (lang.size / totalBytes) * barWidth;
        const rect = `<rect x="${offsetX.toFixed(2)}" y="${barY}" width="${segW.toFixed(2)}" height="${barHeight}" fill="${escapeXml(lang.color)}"/>`;
        offsetX += segW;
        return rect;
      })
      .join('\n    ');

    legendItems = displayed
      .map((lang, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const x = col === 0 ? 25 : 258;
        const y = 86 + row * 23;
        const pct = ((lang.size / totalBytes) * 100).toFixed(2);
        return `
  <g transform="translate(${x}, ${y})">
    <circle cx="5" cy="-4.5" r="5" fill="${escapeXml(lang.color)}"/>
    <text x="17" y="0" class="lang-name">${escapeXml(lang.name)} <tspan class="lang-pct">${pct}%</tspan></text>
  </g>`;
      })
      .join('');
  } else {
    legendItems = `
  <text x="247.5" y="118" class="empty" text-anchor="middle">Sin datos de lenguajes disponibles</text>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="511" height="203" viewBox="-8 -4 511 203" role="img" aria-label="Most Used Languages">
  <style>
    .title { font: 700 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .lang-name { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .lang-pct { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .empty { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
    .footer { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
  </style>
  <defs>
    <clipPath id="lang-bar-clip">
      <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="5"/>
    </clipPath>
  </defs>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="#141321" stroke="#2b2847"/>
  <text x="25" y="34" class="title">Most Used Languages</text>
  <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="5" fill="#2b2847"/>
  <g clip-path="url(#lang-bar-clip)">
    ${barSegments}
  </g>${legendItems}
  <text x="475" y="182" class="footer" text-anchor="end">${escapeXml(footer)}</text>
</svg>
`;
}

async function main() {
  const personalToken = process.env.STATS_TOKEN_PERSONAL?.trim();
  const workToken = process.env.STATS_TOKEN_WORK?.trim();
  const githubToken = process.env.GITHUB_TOKEN?.trim();

  const sources = [];
  if (personalToken) sources.push({ mode: 'viewer', token: personalToken });
  if (workToken) sources.push({ mode: 'viewer', token: workToken });

  if (sources.length === 0) {
    if (!githubToken) {
      throw new Error('Missing STATS_TOKEN_PERSONAL, STATS_TOKEN_WORK, and GITHUB_TOKEN.');
    }
    sources.push({ mode: 'user', login: PRIMARY_LOGIN, token: githubToken });
  }

  const seenLogins = new Set();
  const accountStats = [];

  for (const source of sources) {
    const stats = await collectAccountStats(source);
    const key = stats.login.toLowerCase();
    if (seenLogins.has(key)) continue;
    seenLogins.add(key);
    accountStats.push(stats);
  }

  const combinedDaily = new Map();
  const seenRepos = new Set();
  const languageTotals = new Map();
  const totals = {
    commits: 0,
    prs: 0,
    issues: 0,
    reviews: 0,
    contributedRepos: 0,
    stars: 0,
    totalContributions: 0,
  };

  let includesPrivate = false;
  for (const acc of accountStats) {
    totals.commits += acc.commits;
    totals.prs += acc.prs;
    totals.issues += acc.issues;
    totals.reviews += acc.reviews;
    totals.contributedRepos += acc.contributedRepos;
    totals.stars += acc.stars;
    if (acc.hasPrivate) includesPrivate = true;

    for (const [date, count] of acc.daily.entries()) {
      combinedDaily.set(date, (combinedDaily.get(date) || 0) + count);
    }

    for (const repo of acc.repoLanguages || []) {
      const repoKey = repo.nameWithOwner.toLowerCase();
      if (seenRepos.has(repoKey)) continue;
      seenRepos.add(repoKey);

      for (const edge of repo.edges || []) {
        const name = edge?.node?.name;
        const size = edge?.size || 0;
        if (!name || size <= 0) continue;
        const color = edge.node.color || '#858585';
        const existing = languageTotals.get(name);
        if (existing) {
          existing.size += size;
        } else {
          languageTotals.set(name, { name, color, size });
        }
      }
    }
  }

  const topLangs = Array.from(languageTotals.values()).sort((a, b) => b.size - a.size);

  const streaks = computeStreaks(combinedDaily);
  totals.totalContributions = streaks.totalContributions;

  const statsSvg = renderStatsSvg(totals, accountStats.length, includesPrivate);
  const streakSvg = renderStreakSvg(streaks);
  const topLangsSvg = renderTopLangsSvg(topLangs, accountStats.length, includesPrivate);

  const statsPath = resolve('assets/stats-card.svg');
  const streakPath = resolve('assets/streak-card.svg');
  const topLangsPath = resolve('assets/top-langs-card.svg');

  await mkdir(dirname(statsPath), { recursive: true });
  await writeFile(statsPath, statsSvg, 'utf8');
  await writeFile(streakPath, streakSvg, 'utf8');
  await writeFile(topLangsPath, topLangsSvg, 'utf8');

  console.log(
    JSON.stringify({
      accountsQueried: accountStats.length,
      includesPrivate,
      commits: totals.commits,
      prs: totals.prs,
      issues: totals.issues,
      contributedRepos: totals.contributedRepos,
      stars: totals.stars,
      totalContributions: streaks.totalContributions,
      currentStreak: streaks.currentStreak.length,
      longestStreak: streaks.longestStreak.length,
      topLanguagesCount: topLangs.length,
    }),
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
