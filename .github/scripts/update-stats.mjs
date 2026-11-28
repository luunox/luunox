import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
    createdAt: profileData.createdAt,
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
  <defs>
    <linearGradient id="sBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0d0c18"/>
      <stop offset="100%" stop-color="#151428"/>
    </linearGradient>
    <radialGradient id="sGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#fe428e" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="sBeam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0"/>
      <stop offset="50%" stop-color="#fe428e" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="sClip">
      <rect x="0.5" y="0.5" width="494" height="194" rx="6"/>
    </clipPath>
  </defs>
  <style>
    .title { font: 700 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .label { font: 600 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .value { font: 700 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-val { font: 700 25px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-sub { font: 600 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .footer { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
    .s-glow { animation: sDrift 11s ease-in-out infinite; }
    .s-beam { animation: sSweep 5.5s linear infinite; }
    .s-st1 { animation: sTw 3.1s ease-in-out infinite; }
    .s-st2 { animation: sTw 4.2s ease-in-out 1.1s infinite; }
    @keyframes sDrift {
      0%, 100% { transform: translate(0px, 0px); }
      50% { transform: translate(-35px, 18px); }
    }
    @keyframes sSweep {
      0% { transform: translateX(-160px); }
      100% { transform: translateX(520px); }
    }
    @keyframes sTw {
      0%, 100% { opacity: 0.14; }
      50% { opacity: 0.85; }
    }
  </style>
  <g clip-path="url(#sClip)">
    <rect x="0" y="0" width="495" height="195" fill="url(#sBg)"/>
    <g stroke="#ffffff" stroke-opacity="0.03" stroke-width="1">
      <line x1="0" y1="39" x2="495" y2="39"/><line x1="0" y1="78" x2="495" y2="78"/>
      <line x1="0" y1="117" x2="495" y2="117"/><line x1="0" y1="156" x2="495" y2="156"/>
      <line x1="99" y1="0" x2="99" y2="195"/><line x1="198" y1="0" x2="198" y2="195"/>
      <line x1="297" y1="0" x2="297" y2="195"/><line x1="396" y1="0" x2="396" y2="195"/>
    </g>
    <g class="s-glow"><circle cx="395" cy="90" r="130" fill="url(#sGlow)"/></g>
    <circle class="s-st1" cx="276" cy="24" r="1.2" fill="#a9fef7"/>
    <circle class="s-st2" cx="462" cy="26" r="1.3" fill="#fe428e"/>
    <circle class="s-st1" cx="476" cy="112" r="1.1" fill="#ffffff"/>
    <circle class="s-st2" cx="292" cy="158" r="1.2" fill="#f8d847"/>
    <circle class="s-st1" cx="18" cy="180" r="1.1" fill="#c7d2fe"/>
    <circle class="s-st2" cx="242" cy="48" r="1" fill="#ffffff"/>
    <rect class="s-beam" x="0" y="0.5" width="150" height="2" fill="url(#sBeam)"/>
  </g>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="none" stroke="#2b2847"/>
  <text x="25" y="34" class="title">${escapeXml(title)}</text>
  ${rowsSvg}
  <g transform="translate(382, 95)">
    <circle cx="0" cy="0" r="59" fill="none" stroke="#2b2847" stroke-width="7"/>
    <circle cx="0" cy="0" r="59" fill="none" stroke="#fe428e" stroke-width="7" stroke-dasharray="296 371" stroke-linecap="round" transform="rotate(-90)"/>
    <text x="0" y="3" class="ring-val" text-anchor="middle">${escapeXml(formatCompact(agg.totalContributions))}</text>
    <text x="0" y="21" class="ring-sub" text-anchor="middle">Contribuciones</text>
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
  <defs>
    <linearGradient id="kBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0d0c18"/>
      <stop offset="100%" stop-color="#151428"/>
    </linearGradient>
    <radialGradient id="kGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fb8c00" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#fb8c00" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="kBeam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fb8c00" stop-opacity="0"/>
      <stop offset="50%" stop-color="#f8d847" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#fe428e" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="kClip">
      <rect x="0.5" y="0.5" width="494" height="194" rx="6"/>
    </clipPath>
  </defs>
  <style>
    .num { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #ffffff; }
    .num-accent { font: 700 28px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .heading { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .heading-accent { font: 700 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .range { font: 400 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
    .k-glow { animation: kPulse 4.5s ease-in-out infinite; }
    .k-beam { animation: kSweep 6s linear infinite; }
    .k-st1 { animation: kTw 3.3s ease-in-out infinite; }
    .k-st2 { animation: kTw 4.4s ease-in-out 0.9s infinite; }
    @keyframes kPulse {
      0%, 100% { opacity: 0.65; }
      50% { opacity: 1; }
    }
    @keyframes kSweep {
      0% { transform: translateX(520px); }
      100% { transform: translateX(-160px); }
    }
    @keyframes kTw {
      0%, 100% { opacity: 0.14; }
      50% { opacity: 0.85; }
    }
  </style>
  <g clip-path="url(#kClip)">
    <rect x="0" y="0" width="495" height="195" fill="url(#kBg)"/>
    <g stroke="#ffffff" stroke-opacity="0.03" stroke-width="1">
      <line x1="0" y1="39" x2="495" y2="39"/><line x1="0" y1="78" x2="495" y2="78"/>
      <line x1="0" y1="117" x2="495" y2="117"/><line x1="0" y1="156" x2="495" y2="156"/>
      <line x1="99" y1="0" x2="99" y2="195"/><line x1="198" y1="0" x2="198" y2="195"/>
      <line x1="297" y1="0" x2="297" y2="195"/><line x1="396" y1="0" x2="396" y2="195"/>
    </g>
    <circle class="k-glow" cx="247.5" cy="76" r="115" fill="url(#kGlow)"/>
    <circle class="k-st1" cx="28" cy="24" r="1.2" fill="#a9fef7"/>
    <circle class="k-st2" cx="142" cy="34" r="1.1" fill="#f8d847"/>
    <circle class="k-st1" cx="195" cy="18" r="1.2" fill="#ffffff"/>
    <circle class="k-st2" cx="352" cy="24" r="1.3" fill="#fe428e"/>
    <circle class="k-st1" cx="468" cy="32" r="1.1" fill="#a9fef7"/>
    <circle class="k-st2" cx="44" cy="168" r="1.2" fill="#c7d2fe"/>
    <circle class="k-st1" cx="458" cy="170" r="1.2" fill="#f8d847"/>
    <rect class="k-beam" x="0" y="0.5" width="150" height="2" fill="url(#kBeam)"/>
  </g>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="none" stroke="#2b2847"/>
  <line x1="165" y1="28" x2="165" y2="167" stroke="#2b2847" stroke-width="1"/>
  <line x1="330" y1="28" x2="330" y2="167" stroke="#2b2847" stroke-width="1"/>

  <g transform="translate(82.5, 0)">
    <text x="0" y="78" class="num" text-anchor="middle">${escapeXml(formatNumber(streaks.totalContributions))}</text>
    <text x="0" y="108" class="heading" text-anchor="middle">Total Contributions</text>
    <text x="0" y="132" class="range" text-anchor="middle">${escapeXml(totalRange)}</text>
  </g>

  <g transform="translate(247.5, 0)">
    <circle cx="0" cy="70" r="38" fill="none" stroke="#fb8c00" stroke-width="4.5"/>
    <circle cx="0" cy="32" r="10" fill="#121122"/>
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
  <defs>
    <linearGradient id="lBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0d0c18"/>
      <stop offset="100%" stop-color="#151428"/>
    </linearGradient>
    <radialGradient id="lGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#00e5ff" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="lBeam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00e5ff" stop-opacity="0"/>
      <stop offset="50%" stop-color="#a9fef7" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#7c3aed" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="lClip">
      <rect x="0.5" y="0.5" width="494" height="194" rx="6"/>
    </clipPath>
    <clipPath id="lang-bar-clip">
      <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="5"/>
    </clipPath>
  </defs>
  <style>
    .title { font: 700 18px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .lang-name { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .lang-pct { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .empty { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
    .footer { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }
    .l-glow { animation: lDrift 12s ease-in-out infinite; }
    .l-beam { animation: lSweep 5.2s linear infinite; }
    .l-st1 { animation: lTw 3s ease-in-out infinite; }
    .l-st2 { animation: lTw 4.1s ease-in-out 1.3s infinite; }
    @keyframes lDrift {
      0%, 100% { transform: translate(0px, 0px); }
      50% { transform: translate(45px, -16px); }
    }
    @keyframes lSweep {
      0% { transform: translateX(-160px); }
      100% { transform: translateX(520px); }
    }
    @keyframes lTw {
      0%, 100% { opacity: 0.14; }
      50% { opacity: 0.85; }
    }
  </style>
  <g clip-path="url(#lClip)">
    <rect x="0" y="0" width="495" height="195" fill="url(#lBg)"/>
    <g stroke="#ffffff" stroke-opacity="0.03" stroke-width="1">
      <line x1="0" y1="39" x2="495" y2="39"/><line x1="0" y1="78" x2="495" y2="78"/>
      <line x1="0" y1="117" x2="495" y2="117"/><line x1="0" y1="156" x2="495" y2="156"/>
      <line x1="99" y1="0" x2="99" y2="195"/><line x1="198" y1="0" x2="198" y2="195"/>
      <line x1="297" y1="0" x2="297" y2="195"/><line x1="396" y1="0" x2="396" y2="195"/>
    </g>
    <g class="l-glow"><circle cx="110" cy="145" r="140" fill="url(#lGlow)"/></g>
    <circle class="l-st1" cx="342" cy="24" r="1.2" fill="#a9fef7"/>
    <circle class="l-st2" cx="464" cy="28" r="1.3" fill="#fe428e"/>
    <circle class="l-st1" cx="478" cy="108" r="1.1" fill="#ffffff"/>
    <circle class="l-st2" cx="222" cy="174" r="1.1" fill="#f8d847"/>
    <circle class="l-st1" cx="22" cy="176" r="1.2" fill="#c7d2fe"/>
    <circle class="l-st2" cx="436" cy="162" r="1" fill="#a9fef7"/>
    <rect class="l-beam" x="0" y="0.5" width="150" height="2" fill="url(#lBeam)"/>
  </g>
  <rect x="0.5" y="0.5" width="494" height="194" rx="6" fill="none" stroke="#2b2847"/>
  <text x="25" y="34" class="title">Most Used Languages</text>
  <rect x="${barX}" y="${barY}" width="${barWidth}" height="${barHeight}" rx="5" fill="#2b2847"/>
  <g clip-path="url(#lang-bar-clip)">
    ${barSegments}
  </g>${legendItems}
  <text x="475" y="182" class="footer" text-anchor="end">${escapeXml(footer)}</text>
</svg>
`;
}

function computeTrophyRank(value, tiers) {
  let current = tiers[0];
  let next = tiers[1] || null;
  for (let i = 0; i < tiers.length; i += 1) {
    if (value >= tiers[i].min) {
      current = tiers[i];
      next = tiers[i + 1] || null;
    }
  }
  const progress = next
    ? Math.max(0.08, Math.min(1, (value - current.min) / Math.max(1, next.min - current.min)))
    : 1;
  return { ...current, nextMin: next ? next.min : null, progress };
}

function getRankPalette(rank) {
  if (rank === 'SSS' || rank === 'SS' || rank === 'S') {
    return { main: '#f8d847', accent: '#fff099', ring: '#5c4b14', badgeText: '#141321' };
  }
  if (rank === 'AAA' || rank === 'AA') {
    return { main: '#a9fef7', accent: '#e0fffe', ring: '#1f4e52', badgeText: '#141321' };
  }
  if (rank === 'A') {
    return { main: '#56d364', accent: '#a8f5b0', ring: '#194620', badgeText: '#141321' };
  }
  if (rank === 'B') {
    return { main: '#fb8c00', accent: '#ffc266', ring: '#4f2c00', badgeText: '#141321' };
  }
  return { main: '#8b88a8', accent: '#c2c0d6', ring: '#2b2847', badgeText: '#141321' };
}

function buildTrophies(totals, streaks, languageCount, yearsExp) {
  return [
    {
      title: 'Commits',
      valueLabel: formatCompact(totals.commits),
      ...computeTrophyRank(totals.commits, [
        { min: 0, rank: 'C', subtitle: 'First Commits' },
        { min: 50, rank: 'B', subtitle: 'Committer' },
        { min: 150, rank: 'A', subtitle: 'High Committer' },
        { min: 300, rank: 'AA', subtitle: 'Super Committer' },
        { min: 500, rank: 'AAA', subtitle: 'Ultra Committer' },
        { min: 1000, rank: 'S', subtitle: 'Hyper Committer' },
        { min: 2500, rank: 'SS', subtitle: 'God Committer' },
        { min: 5000, rank: 'SSS', subtitle: 'Legend Committer' },
      ]),
    },
    {
      title: 'Pull Requests',
      valueLabel: `${formatNumber(totals.prs)} PRs`,
      ...computeTrophyRank(totals.prs, [
        { min: 0, rank: 'C', subtitle: 'First PR' },
        { min: 5, rank: 'B', subtitle: 'PR Contributor' },
        { min: 15, rank: 'A', subtitle: 'PR Builder' },
        { min: 40, rank: 'AA', subtitle: 'PR Reviewer' },
        { min: 80, rank: 'AAA', subtitle: 'PR Specialist' },
        { min: 120, rank: 'S', subtitle: 'PR Master' },
        { min: 250, rank: 'SS', subtitle: 'PR Legend' },
        { min: 500, rank: 'SSS', subtitle: 'PR Grandmaster' },
      ]),
    },
    {
      title: 'Contributions',
      valueLabel: formatCompact(totals.totalContributions),
      ...computeTrophyRank(totals.totalContributions, [
        { min: 0, rank: 'C', subtitle: 'Starter' },
        { min: 50, rank: 'B', subtitle: 'Contributor' },
        { min: 200, rank: 'A', subtitle: 'Regular Dev' },
        { min: 400, rank: 'AA', subtitle: 'Core Builder' },
        { min: 700, rank: 'AAA', subtitle: 'Active Builder' },
        { min: 1200, rank: 'S', subtitle: 'Top Builder' },
        { min: 2500, rank: 'SS', subtitle: 'Power Builder' },
        { min: 5000, rank: 'SSS', subtitle: 'Elite Builder' },
      ]),
    },
    {
      title: 'Longest Streak',
      valueLabel: `${streaks.longestStreak.length} days`,
      ...computeTrophyRank(streaks.longestStreak.length, [
        { min: 0, rank: 'C', subtitle: 'Warming Up' },
        { min: 3, rank: 'B', subtitle: 'Consistent' },
        { min: 7, rank: 'A', subtitle: 'Streak Runner' },
        { min: 14, rank: 'AA', subtitle: 'Focused Dev' },
        { min: 30, rank: 'AAA', subtitle: 'Monthly Streak' },
        { min: 60, rank: 'S', subtitle: 'Unstoppable' },
        { min: 120, rank: 'SS', subtitle: 'Iron Streak' },
        { min: 365, rank: 'SSS', subtitle: 'Year-Round' },
      ]),
    },
    {
      title: 'Polyglot',
      valueLabel: `${languageCount} langs`,
      ...computeTrophyRank(languageCount, [
        { min: 0, rank: 'C', subtitle: 'Explorer' },
        { min: 2, rank: 'B', subtitle: 'Bilingual' },
        { min: 4, rank: 'A', subtitle: 'Versatile' },
        { min: 6, rank: 'AA', subtitle: 'Full Stack' },
        { min: 8, rank: 'AAA', subtitle: 'Multi-Stack' },
        { min: 12, rank: 'S', subtitle: 'Polyglot Dev' },
        { min: 16, rank: 'SS', subtitle: 'Arch Polyglot' },
        { min: 20, rank: 'SSS', subtitle: 'Master Polyglot' },
      ]),
    },
    {
      title: 'Experience',
      valueLabel: `${yearsExp} yrs`,
      ...computeTrophyRank(yearsExp, [
        { min: 0, rank: 'C', subtitle: 'Newcomer' },
        { min: 1, rank: 'B', subtitle: 'Developer' },
        { min: 2, rank: 'A', subtitle: 'Seasoned Dev' },
        { min: 3, rank: 'AA', subtitle: 'Senior Dev' },
        { min: 5, rank: 'AAA', subtitle: 'Veteran Dev' },
        { min: 7, rank: 'S', subtitle: 'Master Dev' },
        { min: 10, rank: 'SS', subtitle: 'Grandmaster' },
        { min: 15, rank: 'SSS', subtitle: 'Legend' },
      ]),
    },
  ];
}

function renderTrophyGroupSvg(trophies, label) {
  const cardW = 157;
  const cardH = 165;
  const gap = 12;

  const cards = trophies
    .map((t, idx) => {
      const x = idx * (cardW + gap);
      const p = getRankPalette(t.rank);
      const barW = Math.round(121 * t.progress);
      const rankFontSize = t.rank.length >= 3 ? 11 : t.rank.length === 2 ? 12.5 : 14;

      return `
  <g transform="translate(${x}, 0)">
    <g clip-path="url(#tc${idx})">
      <rect x="0" y="0" width="${cardW}" height="${cardH}" fill="url(#tCardBg)"/>
      <g stroke="#ffffff" stroke-opacity="0.03" stroke-width="1">
        <line x1="0" y1="41" x2="${cardW}" y2="41"/><line x1="0" y1="82" x2="${cardW}" y2="82"/><line x1="0" y1="123" x2="${cardW}" y2="123"/>
        <line x1="52" y1="0" x2="52" y2="${cardH}"/><line x1="104" y1="0" x2="104" y2="${cardH}"/>
      </g>
      <circle class="t-st1" cx="18" cy="36" r="1.1" fill="#a9fef7" style="animation-delay:${(idx * 0.7).toFixed(1)}s"/>
      <circle class="t-st2" cx="138" cy="46" r="1.2" fill="#fe428e" style="animation-delay:${(idx * 0.9).toFixed(1)}s"/>
      <circle class="t-st1" cx="22" cy="118" r="1" fill="#f8d847" style="animation-delay:${(idx * 1.1).toFixed(1)}s"/>
      <circle class="t-st2" cx="140" cy="114" r="1.1" fill="#ffffff" style="animation-delay:${(idx * 0.5).toFixed(1)}s"/>
      <rect class="t-beam" x="0" y="0.5" width="75" height="2" fill="url(#tBeam)" style="animation-delay:${(idx * 1.4).toFixed(1)}s"/>
    </g>
    <rect x="0.5" y="0.5" width="${cardW - 1}" height="${cardH - 1}" rx="6" fill="none" stroke="#2b2847"/>
    <text x="${cardW / 2}" y="24" class="t-title" text-anchor="middle">${escapeXml(t.title)}</text>

    <g transform="translate(${cardW / 2}, 62)">
      <circle class="t-aura" cx="0" cy="0" r="24" fill="${p.ring}" style="animation-delay:${(idx * 0.8).toFixed(1)}s"/>
      <path d="M-13,-14 H13 V-4 C13,5 7,11 0,12 C-7,11 -13,5 -13,-4 Z" fill="${p.main}"/>
      <path d="M-13,-11 H-19 C-19,-3 -16,2 -11,3" fill="none" stroke="${p.main}" stroke-width="2.6" stroke-linecap="round"/>
      <path d="M13,-11 H19 C19,-3 16,2 11,3" fill="none" stroke="${p.main}" stroke-width="2.6" stroke-linecap="round"/>
      <rect x="-3.5" y="11" width="7" height="6" fill="${p.main}"/>
      <rect x="-10" y="16.5" width="20" height="3.5" rx="1.5" fill="${p.accent}"/>
      <text x="0" y="0" fill="${p.badgeText}" font-family="'Segoe UI', Ubuntu, Sans-Serif" font-weight="800" font-size="${rankFontSize}" text-anchor="middle">${escapeXml(t.rank)}</text>
    </g>

    <text x="${cardW / 2}" y="110" class="t-sub" text-anchor="middle">${escapeXml(t.subtitle)}</text>
    <text x="${cardW / 2}" y="129" class="t-val" text-anchor="middle">${escapeXml(t.valueLabel)}</text>
    <rect x="18" y="142" width="121" height="6" rx="3" fill="#2b2847"/>
    <rect x="18" y="142" width="${barW}" height="6" rx="3" fill="${p.main}"/>
  </g>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="511" height="173" viewBox="-8 -4 511 173" role="img" aria-label="${escapeXml(label)}">
  <defs>
    <linearGradient id="tCardBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0d0c18"/>
      <stop offset="100%" stop-color="#151428"/>
    </linearGradient>
    <linearGradient id="tBeam" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0"/>
      <stop offset="50%" stop-color="#a9fef7" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#fe428e" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="tc0"><rect x="0.5" y="0.5" width="${cardW - 1}" height="${cardH - 1}" rx="6"/></clipPath>
    <clipPath id="tc1"><rect x="0.5" y="0.5" width="${cardW - 1}" height="${cardH - 1}" rx="6"/></clipPath>
    <clipPath id="tc2"><rect x="0.5" y="0.5" width="${cardW - 1}" height="${cardH - 1}" rx="6"/></clipPath>
  </defs>
  <style>
    .t-title { font: 700 13.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .t-sub { font: 600 11.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .t-val { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .t-aura { animation: tPulse 3.6s ease-in-out infinite; }
    .t-beam { animation: tSweep 5s linear infinite; }
    .t-st1 { animation: tTw 3.2s ease-in-out infinite; }
    .t-st2 { animation: tTw 4.3s ease-in-out infinite; }
    @keyframes tPulse {
      0%, 100% { opacity: 0.4; }
      50% { opacity: 0.88; }
    }
    @keyframes tSweep {
      0% { transform: translateX(-80px); }
      100% { transform: translateX(170px); }
    }
    @keyframes tTw {
      0%, 100% { opacity: 0.14; }
      50% { opacity: 0.85; }
    }
  </style>${cards}
</svg>
`;
}

function renderProfileDashboardSvg(totals, streaks, topLangs, trophies, techCategories, accountCount, includesPrivate) {
  const today = new Date().toISOString().slice(0, 10);
  const footer =
    accountCount > 1
      ? `${accountCount} cuentas (incl. privado) · ${today}`
      : includesPrivate
        ? `1 cuenta (incl. privado) · ${today}`
        : `1 cuenta (público) · ${today}`;

  const totalRange = `${formatShortDate(streaks.firstContributionDate)} - Present`;
  const currentRange =
    streaks.currentStreak.length > 0
      ? `${formatShortDate(streaks.currentStreak.start)} - ${formatShortDate(streaks.currentStreak.end)}`
      : 'Sin racha activa';
  const longestRange =
    streaks.longestStreak.length > 0
      ? `${formatShortDate(streaks.longestStreak.start)} - ${formatShortDate(streaks.longestStreak.end)}`
      : 'Sin contribuciones';

  // Tech stack layout (67 inline vector icons across 7 categories)
  const safeTechCategories = Array.isArray(techCategories) ? techCategories : [];
  const totalTechCount = safeTechCategories.reduce((sum, c) => sum + (c.items?.length || 0), 0);
  const perRow = 11;
  const tileW = 66;
  const tileH = 66;
  const gapX = 9;
  const gapY = 8;
  const padX = 18;

  let curY = 1366;
  const techSectionsSvg = safeTechCategories
    .map((cat) => {
      const items = cat.items || [];
      const rows = Math.max(1, Math.ceil(items.length / perRow));
      const cardH = 36 + rows * tileH + (rows - 1) * gapY + 14;
      const tilesSvg = items
        .map((item, idx) => {
          const col = idx % perRow;
          const row = Math.floor(idx / perRow);
          const tx = padX + col * (tileW + gapX);
          const ty = 36 + row * (tileH + gapY);
          const fillAttr = item.rootFill ? ` fill="${escapeXml(item.rootFill)}"` : '';
          return `
        <g transform="translate(${tx}, ${ty})">
          <rect x="0.5" y="0.5" width="${tileW - 1}" height="${tileH - 1}" rx="9" fill="#17152c" fill-opacity="0.72" stroke="#2f2c52" stroke-width="0.9"/>
          <svg x="16" y="8" width="34" height="34" viewBox="${escapeXml(item.viewBox)}"${fillAttr} preserveAspectRatio="xMidYMid meet">${item.inner}</svg>
          <text x="${tileW / 2}" y="56" class="tech-lbl" text-anchor="middle">${escapeXml(item.name)}</text>
        </g>`;
        })
        .join('');

      const block = `
    <g transform="translate(24, ${curY})">
      <rect x="0.5" y="0.5" width="851" height="${cardH - 1}" rx="10" fill="#0f0e1e" fill-opacity="0.78" stroke="#2b2847"/>
      <text x="18" y="23" class="cat-title">${escapeXml(cat.title)}</text>
      <text x="834" y="22" class="cat-count" text-anchor="end">${items.length} tech</text>${tilesSvg}
    </g>`;
      curY += cardH + 12;
      return block;
    })
    .join('');

  const footerTopY = curY + 8;
  const totalH = footerTopY + 96;

  // Deterministic rich starfield across the entire unified space canvas
  const starSpecs = [
    [42, 26, 1.4, '#a9fef7', 'st1'], [118, 52, 1.1, '#ffffff', 'st2'], [196, 22, 1.5, '#fe428e', 'st3'],
    [288, 64, 1.2, '#f8d847', 'st1'], [612, 28, 1.4, '#a9fef7', 'st2'], [708, 56, 1.2, '#f8d847', 'st3'],
    [814, 30, 1.8, '#fe428e', 'st1'], [864, 88, 1.2, '#ffffff', 'st2'], [58, 152, 1.3, '#f8d847', 'st3'],
    [842, 168, 1.5, '#a9fef7', 'st1'], [114, 244, 1.2, '#c7d2fe', 'st2'], [784, 248, 1.3, '#fe428e', 'st3'],
    [34, 286, 1.4, '#a9fef7', 'st1'], [254, 282, 1.1, '#ffffff', 'st2'], [642, 284, 1.3, '#f8d847', 'st3'],
    [872, 290, 1.2, '#a9fef7', 'st1'], [14, 380, 1.1, '#fe428e', 'st2'], [886, 445, 1.3, '#c7d2fe', 'st3'],
    [12, 540, 1.2, '#f8d847', 'st1'], [888, 590, 1.1, '#a9fef7', 'st2'], [65, 654, 1.3, '#ffffff', 'st3'],
    [290, 650, 1.2, '#fe428e', 'st1'], [598, 652, 1.4, '#a9fef7', 'st2'], [832, 656, 1.2, '#f8d847', 'st3'],
    [450, 692, 1.2, '#c7d2fe', 'st1'], [796, 688, 1.4, '#fe428e', 'st2'], [446, 785, 1.2, '#a9fef7', 'st3'],
    [450, 862, 1.1, '#f8d847', 'st1'], [12, 795, 1.2, '#ffffff', 'st2'], [888, 820, 1.3, '#fe428e', 'st3'],
    [130, 912, 1.2, '#a9fef7', 'st1'], [452, 910, 1.3, '#f8d847', 'st2'], [762, 912, 1.1, '#c7d2fe', 'st3'],
    [12, 995, 1.3, '#fe428e', 'st1'], [888, 1020, 1.2, '#a9fef7', 'st2'], [92, 1086, 1.3, '#f8d847', 'st3'],
    [340, 1084, 1.1, '#ffffff', 'st1'], [580, 1086, 1.4, '#fe428e', 'st2'], [810, 1084, 1.2, '#a9fef7', 'st3'],
    [475, 1118, 1.2, '#c7d2fe', 'st1'], [760, 1120, 1.3, '#f8d847', 'st2'], [12, 1210, 1.2, '#a9fef7', 'st3'],
    [888, 1230, 1.3, '#fe428e', 'st1'], [86, 1304, 1.4, '#ffffff', 'st2'], [265, 1314, 1.2, '#f8d847', 'st3'],
    [450, 1306, 1.5, '#a9fef7', 'st1'], [652, 1312, 1.3, '#fe428e', 'st2'], [822, 1302, 1.2, '#c7d2fe', 'st3'],
    [665, 348, 1.2, '#a9fef7', 'st1'], [765, 382, 1.4, '#fe428e', 'st2'], [842, 420, 1.1, '#ffffff', 'st3'],
    [792, 512, 1.3, '#f8d847', 'st1'], [720, 588, 1.2, '#a9fef7', 'st2'], [848, 608, 1.1, '#c7d2fe', 'st3'],
    // Tech stack + footer region stars
    [12, 1425, 1.2, '#a9fef7', 'st1'], [888, 1455, 1.3, '#fe428e', 'st2'], [140, 1486, 1.1, '#f8d847', 'st3'],
    [690, 1487, 1.2, '#ffffff', 'st1'], [12, 1595, 1.3, '#fe428e', 'st2'], [888, 1620, 1.2, '#a9fef7', 'st3'],
    [260, 1686, 1.2, '#c7d2fe', 'st1'], [770, 1686, 1.3, '#f8d847', 'st2'], [12, 1760, 1.2, '#a9fef7', 'st3'],
    [888, 1790, 1.3, '#fe428e', 'st1'], [430, 1814, 1.1, '#ffffff', 'st2'], [12, 1890, 1.3, '#f8d847', 'st3'],
    [888, 1920, 1.2, '#a9fef7', 'st1'], [180, 1942, 1.2, '#fe428e', 'st2'], [720, 1942, 1.1, '#c7d2fe', 'st3'],
    [12, 2025, 1.3, '#a9fef7', 'st1'], [888, 2050, 1.2, '#f8d847', 'st2'], [360, 2070, 1.2, '#ffffff', 'st3'],
    [12, 2150, 1.2, '#fe428e', 'st1'], [888, 2175, 1.3, '#a9fef7', 'st2'], [590, 2198, 1.2, '#f8d847', 'st3'],
    [12, 2275, 1.3, '#c7d2fe', 'st1'], [888, 2295, 1.2, '#fe428e', 'st2'],
    [72, footerTopY + 14, 1.4, '#a9fef7', 'st1'], [188, footerTopY + 22, 1.2, '#fe428e', 'st2'],
    [325, footerTopY + 12, 1.4, '#f8d847', 'st3'], [470, footerTopY + 16, 1.2, '#ffffff', 'st1'],
    [615, footerTopY + 20, 1.3, '#a9fef7', 'st2'], [748, footerTopY + 14, 1.4, '#fe428e', 'st3'],
    [840, footerTopY + 22, 1.2, '#f8d847', 'st1'],
  ];
  const starsSvg = starSpecs
    .map(([cx, cy, r, fill, cls]) => `<circle class="${cls}" cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`)
    .join('\n    ');

  // Subtle horizontal & vertical tech grid across entire canvas
  const hGrid = [];
  for (let y = 50; y < totalH; y += 65) {
    hGrid.push(`<line x1="0" y1="${y}" x2="900" y2="${y}"/>`);
  }
  const vGrid = [];
  for (let x = 90; x < 900; x += 90) {
    vGrid.push(`<line x1="${x}" y1="0" x2="${x}" y2="${totalH}"/>`);
  }

  // Stats rows (inside 418x195 card)
  const statRows = [
    { label: 'Total Commits', value: formatNumber(totals.commits), icon: 'commit' },
    { label: 'Total PRs', value: formatNumber(totals.prs), icon: 'pr' },
    { label: 'Total Issues', value: formatNumber(totals.issues), icon: 'issue' },
    { label: 'Contributed to', value: formatNumber(totals.contributedRepos), icon: 'repo' },
    { label: 'Total Stars', value: formatNumber(totals.stars), icon: 'star' },
  ];
  const statIcons = {
    commit: `<circle cx="8" cy="8" r="2.5" fill="none" stroke="#fe428e" stroke-width="1.6"/><line x1="2" y1="8" x2="5.5" y2="8" stroke="#fe428e" stroke-width="1.6" stroke-linecap="round"/><line x1="10.5" y1="8" x2="14" y2="8" stroke="#fe428e" stroke-width="1.6" stroke-linecap="round"/>`,
    pr: `<circle cx="4.5" cy="4" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="4.5" cy="12" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="11.5" cy="12" r="1.8" fill="none" stroke="#fe428e" stroke-width="1.5"/><line x1="4.5" y1="5.8" x2="4.5" y2="10.2" stroke="#fe428e" stroke-width="1.5"/><path d="M6.3 4h3.2a2 2 0 0 1 2 2v4.2" fill="none" stroke="#fe428e" stroke-width="1.5"/>`,
    issue: `<circle cx="8" cy="8" r="5.5" fill="none" stroke="#fe428e" stroke-width="1.5"/><circle cx="8" cy="8" r="1.3" fill="#fe428e"/>`,
    repo: `<rect x="3" y="2.5" width="10" height="11" rx="1.5" fill="none" stroke="#fe428e" stroke-width="1.5"/><line x1="3" y1="10.5" x2="13" y2="10.5" stroke="#fe428e" stroke-width="1.4"/>`,
    star: `<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6z" fill="none" stroke="#fe428e" stroke-width="1.4" stroke-linejoin="round"/>`,
  };
  const statRowsSvg = statRows
    .map((row, idx) => {
      const y = 60 + idx * 24;
      return `
      <g transform="translate(20, ${y})">
        <g transform="translate(0, -12)">${statIcons[row.icon]}</g>
        <text x="23" y="0" class="s-label">${escapeXml(row.label)}:</text>
        <text x="200" y="0" class="s-val" text-anchor="end">${escapeXml(row.value)}</text>
      </g>`;
    })
    .join('');

  // Most Used Languages (full-width 852x142 card: 4 cols x 2 rows)
  const displayedLangs = topLangs.slice(0, 8);
  const totalLangBytes = displayedLangs.reduce((sum, l) => sum + l.size, 0);
  const langBarX = 24;
  const langBarY = 48;
  const langBarW = 804;
  const langBarH = 12;
  let langBarSegments = '';
  let langLegendSvg = '';
  if (displayedLangs.length > 0 && totalLangBytes > 0) {
    let ox = langBarX;
    langBarSegments = displayedLangs
      .map((lang, idx) => {
        const isLast = idx === displayedLangs.length - 1;
        const w = isLast ? Math.max(0, langBarX + langBarW - ox) : (lang.size / totalLangBytes) * langBarW;
        const r = `<rect x="${ox.toFixed(2)}" y="${langBarY}" width="${w.toFixed(2)}" height="${langBarH}" fill="${escapeXml(lang.color)}"/>`;
        ox += w;
        return r;
      })
      .join('\n      ');

    langLegendSvg = displayedLangs
      .map((lang, idx) => {
        const col = idx % 4;
        const row = Math.floor(idx / 4);
        const x = 24 + col * 204;
        const y = 88 + row * 28;
        const pct = ((lang.size / totalLangBytes) * 100).toFixed(2);
        return `
      <g transform="translate(${x}, ${y})">
        <circle cx="5" cy="-4.5" r="5" fill="${escapeXml(lang.color)}"/>
        <text x="16" y="0" class="lang-name">${escapeXml(lang.name)} <tspan class="lang-pct">${pct}%</tspan></text>
      </g>`;
      })
      .join('');
  } else {
    langLegendSvg = `<text x="426" y="100" class="muted" text-anchor="middle">Sin datos de lenguajes disponibles</text>`;
  }

  // All 6 Trophies in one full-width row (6 * 132 + 5 * 12 = 852px)
  const tCardW = 132;
  const tCardH = 156;
  const tGap = 12;
  const trophiesSvg = trophies
    .slice(0, 6)
    .map((t, idx) => {
      const tx = idx * (tCardW + tGap);
      const p = getRankPalette(t.rank);
      const barW = Math.round(98 * t.progress);
      const rankFontSize = t.rank.length >= 3 ? 10.5 : t.rank.length === 2 ? 12 : 13.5;
      return `
      <g transform="translate(${tx}, 0)">
        <rect x="0.5" y="0.5" width="${tCardW - 1}" height="${tCardH - 1}" rx="8" fill="#0f0e1e" fill-opacity="0.78" stroke="#2b2847"/>
        <text x="${tCardW / 2}" y="22" class="tr-title" text-anchor="middle">${escapeXml(t.title)}</text>
        <g transform="translate(${tCardW / 2}, 58)">
          <circle class="t-aura" cx="0" cy="0" r="22" fill="${p.ring}" style="animation-delay:${(idx * 0.6).toFixed(1)}s"/>
          <path d="M-12,-13 H12 V-4 C12,5 6.5,10 0,11 C-6.5,10 -12,5 -12,-4 Z" fill="${p.main}"/>
          <path d="M-12,-10 H-17.5 C-17.5,-3 -14.5,2 -10,3" fill="none" stroke="${p.main}" stroke-width="2.4" stroke-linecap="round"/>
          <path d="M12,-10 H17.5 C17.5,-3 14.5,2 10,3" fill="none" stroke="${p.main}" stroke-width="2.4" stroke-linecap="round"/>
          <rect x="-3" y="10" width="6" height="5.5" fill="${p.main}"/>
          <rect x="-9" y="15" width="18" height="3.2" rx="1.4" fill="${p.accent}"/>
          <text x="0" y="0" fill="${p.badgeText}" font-family="'Segoe UI', Ubuntu, Sans-Serif" font-weight="800" font-size="${rankFontSize}" text-anchor="middle">${escapeXml(t.rank)}</text>
        </g>
        <text x="${tCardW / 2}" y="104" class="tr-sub" text-anchor="middle">${escapeXml(t.subtitle)}</text>
        <text x="${tCardW / 2}" y="122" class="tr-val" text-anchor="middle">${escapeXml(t.valueLabel)}</text>
        <rect x="17" y="135" width="98" height="5.5" rx="2.75" fill="#2b2847"/>
        <rect x="17" y="135" width="${barW}" height="5.5" rx="2.75" fill="${p.main}"/>
      </g>`;
    })
    .join('');

  const dividerAt = (y, cls = 'div-beam1') => `
    <g transform="translate(24, ${y})">
      <rect x="0" y="5" width="852" height="1.5" rx="0.75" fill="url(#divBase)"/>
      <g clip-path="url(#divClip)">
        <rect class="${cls}" x="0" y="4.5" width="180" height="2.5" fill="url(#beamPink)"/>
      </g>
      <circle class="node" cx="210" cy="5.75" r="2.2" fill="#fe428e"/>
      <polygon class="node" points="426,1.5 430.5,5.75 426,10 421.5,5.75" fill="#a9fef7"/>
      <circle class="node" cx="642" cy="5.75" r="2.2" fill="#f8d847"/>
    </g>`;

  const wBackBase = totalH - 58;
  const wFrontBase = totalH - 42;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="${totalH}" viewBox="0 0 900 ${totalH}" role="img" aria-label="Kevin Rojas - Full Stack Developer Space Dashboard">
  <defs>
    <linearGradient id="spaceBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b0a16"/>
      <stop offset="30%" stop-color="#14122a"/>
      <stop offset="65%" stop-color="#0f1224"/>
      <stop offset="100%" stop-color="#131024"/>
    </linearGradient>
    <radialGradient id="nebPink" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0.30"/>
      <stop offset="100%" stop-color="#fe428e" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="nebCyan" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#00e5ff" stop-opacity="0.24"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="nebViolet" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7c3aed" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="#7c3aed" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="nebOrange" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fb8c00" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#fb8c00" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="titleGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e"/>
      <stop offset="50%" stop-color="#f8d847"/>
      <stop offset="100%" stop-color="#a9fef7"/>
    </linearGradient>
    <linearGradient id="waveG1" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0.34"/>
      <stop offset="50%" stop-color="#7c3aed" stop-opacity="0.38"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0.34"/>
    </linearGradient>
    <linearGradient id="waveG2" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00e5ff" stop-opacity="0.22"/>
      <stop offset="50%" stop-color="#fe428e" stop-opacity="0.26"/>
      <stop offset="100%" stop-color="#f8d847" stop-opacity="0.22"/>
    </linearGradient>
    <linearGradient id="divBase" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0"/>
      <stop offset="20%" stop-color="#2b2847" stop-opacity="0.9"/>
      <stop offset="50%" stop-color="#7c3aed" stop-opacity="0.75"/>
      <stop offset="80%" stop-color="#2b2847" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="beamPink" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e" stop-opacity="0"/>
      <stop offset="50%" stop-color="#a9fef7" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#fe428e" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="termTop" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#fe428e"/>
      <stop offset="50%" stop-color="#7c3aed"/>
      <stop offset="100%" stop-color="#00e5ff"/>
    </linearGradient>
    <linearGradient id="scanGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#00e5ff" stop-opacity="0"/>
      <stop offset="50%" stop-color="#a9fef7" stop-opacity="0.07"/>
      <stop offset="100%" stop-color="#00e5ff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="meteorG" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#a9fef7" stop-opacity="0"/>
      <stop offset="85%" stop-color="#a9fef7" stop-opacity="0.85"/>
      <stop offset="100%" stop-color="#ffffff" stop-opacity="1"/>
    </linearGradient>
    <clipPath id="outerClip"><rect x="0.5" y="0.5" width="899" height="${totalH - 1}" rx="14"/></clipPath>
    <clipPath id="divClip"><rect x="0" y="4.5" width="852" height="2.5" rx="1.25"/></clipPath>
    <clipPath id="termClip"><rect x="0.5" y="0.5" width="851" height="331" rx="10"/></clipPath>
    <clipPath id="langBarClip"><rect x="${langBarX}" y="${langBarY}" width="${langBarW}" height="${langBarH}" rx="6"/></clipPath>
  </defs>

  <style>
    .greeting { font: 600 14px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #a9fef7; letter-spacing: 2.5px; text-transform: uppercase; }
    .hero-name { font: 800 39px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: url(#titleGrad); }
    .hero-role { font: 500 16px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #e2e8f0; }
    .pill-txt { font: 600 11.5px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #cbd5e1; }
    .bio { font: 400 14px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #dbe4f0; }
    .b-hi { font: 700 14px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #ffffff; }
    .b-pink { font: 700 14px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #fe428e; }
    .b-cyan { font: 700 14px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #a9fef7; }
    .sec-title { font: 700 16px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #e2e8f0; }
    .cat-title { font: 700 13px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #a9fef7; }
    .cat-count { font: 600 10.5px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #8b88a8; }
    .tech-lbl { font: 600 9px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #cbd5e1; }
    .f-txt { font: 600 13.5px 'Segoe UI', -apple-system, BlinkMacSystemFont, Ubuntu, sans-serif; fill: #e2e8f0; letter-spacing: 0.6px; }

    .hdr { font: 600 12px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #94a3b8; }
    .status { font: 700 10.5px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #56d364; letter-spacing: 1px; }
    .ln { font: 400 12.5px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #4b486b; }
    .k { font: 700 13px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #fe428e; }
    .v { font: 500 13px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #a9fef7; }
    .s { font: 500 13px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #f8d847; }
    .p { font: 500 13px 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; fill: #8b88a8; }

    .c-title { font: 700 17px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .s-label { font: 600 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .s-val { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-val { font: 700 24px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .ring-sub { font: 600 10.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .c-footer { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }

    .k-num { font: 700 25px 'Segoe UI', Ubuntu, Sans-Serif; fill: #ffffff; }
    .k-num-acc { font: 700 25px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .k-head { font: 600 11.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .k-head-acc { font: 700 12px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fb8c00; }
    .k-range { font: 400 10px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }

    .lang-name { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .lang-pct { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }
    .muted { font: 600 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: #8b88a8; }

    .tr-title { font: 700 12.5px 'Segoe UI', Ubuntu, Sans-Serif; fill: #fe428e; }
    .tr-sub { font: 600 11px 'Segoe UI', Ubuntu, Sans-Serif; fill: #a9fef7; }
    .tr-val { font: 700 12px 'Segoe UI', Ubuntu, Sans-Serif; fill: #f8d847; }

    .orb1 { animation: f1 13s ease-in-out infinite; }
    .orb2 { animation: f2 16s ease-in-out infinite; }
    .orb3 { animation: f3 12s ease-in-out infinite; }
    .st1 { animation: tw 3.0s ease-in-out infinite; }
    .st2 { animation: tw 4.2s ease-in-out 1.1s infinite; }
    .st3 { animation: tw 2.7s ease-in-out 0.5s infinite; }
    .meteor1 { animation: sh1 8.5s ease-in infinite; }
    .meteor2 { animation: sh2 11s ease-in 3.5s infinite; }
    .meteor3 { animation: sh3 13s ease-in 6.5s infinite; }
    .scan { animation: scanM 7.5s linear infinite; }
    .blink { animation: bl 1.1s steps(1) infinite; }
    .led { animation: lp 2.4s ease-in-out infinite; }
    .div-beam1 { animation: swR 5s linear infinite; }
    .div-beam2 { animation: swL 6.2s linear infinite; }
    .node { animation: lp 3s ease-in-out infinite; }
    .t-aura { animation: tp 3.6s ease-in-out infinite; }
    .w-back { animation: wb 15s linear infinite; }
    .w-front { animation: wf 10s linear infinite; }

    @keyframes f1 { 0%, 100% { transform: translate(0px, 0px); } 50% { transform: translate(48px, 24px); } }
    @keyframes f2 { 0%, 100% { transform: translate(0px, 0px); } 50% { transform: translate(-52px, -22px); } }
    @keyframes f3 { 0%, 100% { transform: translate(0px, 0px); } 50% { transform: translate(32px, -26px); } }
    @keyframes tw { 0%, 100% { opacity: 0.16; } 50% { opacity: 0.95; } }
    @keyframes sh1 {
      0%, 74% { transform: translate(-120px, 20px); opacity: 0; }
      78% { opacity: 0.92; }
      94% { transform: translate(820px, 180px); opacity: 0; }
      100% { transform: translate(820px, 180px); opacity: 0; }
    }
    @keyframes sh2 {
      0%, 76% { transform: translate(-120px, 680px); opacity: 0; }
      80% { opacity: 0.9; }
      96% { transform: translate(840px, 840px); opacity: 0; }
      100% { transform: translate(840px, 840px); opacity: 0; }
    }
    @keyframes sh3 {
      0%, 78% { transform: translate(-120px, 1520px); opacity: 0; }
      82% { opacity: 0.88; }
      96% { transform: translate(840px, 1680px); opacity: 0; }
      100% { transform: translate(840px, 1680px); opacity: 0; }
    }
    @keyframes scanM { 0% { transform: translateY(-50px); } 100% { transform: translateY(340px); } }
    @keyframes bl { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
    @keyframes lp { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
    @keyframes swR { 0% { transform: translateX(-200px); } 100% { transform: translateX(880px); } }
    @keyframes swL { 0% { transform: translateX(880px); } 100% { transform: translateX(-200px); } }
    @keyframes tp { 0%, 100% { opacity: 0.4; } 50% { opacity: 0.88; } }
    @keyframes wb { 0% { transform: translateX(0px); } 100% { transform: translateX(-900px); } }
    @keyframes wf { 0% { transform: translateX(-900px); } 100% { transform: translateX(0px); } }
  </style>

  <g clip-path="url(#outerClip)">
    <!-- Continuous unified space background -->
    <rect width="900" height="${totalH}" fill="url(#spaceBg)"/>

    <!-- Subtle full-canvas tech grid -->
    <g stroke="#ffffff" stroke-opacity="0.025" stroke-width="1">
      ${hGrid.join('')}
      ${vGrid.join('')}
    </g>

    <!-- Drifting cosmic nebulas throughout the entire dashboard -->
    <g class="orb1"><circle cx="165" cy="95" r="220" fill="url(#nebPink)"/></g>
    <g class="orb2"><circle cx="745" cy="145" r="230" fill="url(#nebCyan)"/></g>
    <g class="orb3"><circle cx="210" cy="520" r="230" fill="url(#nebViolet)"/></g>
    <g class="orb1"><circle cx="720" cy="820" r="220" fill="url(#nebOrange)"/></g>
    <g class="orb2"><circle cx="195" cy="960" r="220" fill="url(#nebPink)"/></g>
    <g class="orb3"><circle cx="715" cy="1210" r="230" fill="url(#nebCyan)"/></g>
    <g class="orb1"><circle cx="190" cy="1560" r="240" fill="url(#nebViolet)"/></g>
    <g class="orb2"><circle cx="735" cy="1860" r="240" fill="url(#nebPink)"/></g>
    <g class="orb3"><circle cx="220" cy="2160" r="230" fill="url(#nebCyan)"/></g>
    <g class="orb1"><circle cx="710" cy="${totalH - 70}" r="220" fill="url(#nebViolet)"/></g>

    <!-- Continuous starfield across the whole canvas -->
    ${starsSvg}

    <!-- Shooting stars -->
    <g class="meteor1">
      <line x1="0" y1="0" x2="78" y2="14" stroke="url(#meteorG)" stroke-width="1.5" stroke-linecap="round"/>
      <circle cx="78" cy="14" r="1.8" fill="#ffffff"/>
    </g>
    <g class="meteor2">
      <line x1="0" y1="0" x2="72" y2="12" stroke="url(#meteorG)" stroke-width="1.4" stroke-linecap="round"/>
      <circle cx="72" cy="12" r="1.6" fill="#ffffff"/>
    </g>
    <g class="meteor3">
      <line x1="0" y1="0" x2="74" y2="13" stroke="url(#meteorG)" stroke-width="1.4" stroke-linecap="round"/>
      <circle cx="74" cy="13" r="1.6" fill="#ffffff"/>
    </g>

    <!-- ==================== 1. HERO + BIO ==================== -->
    <text x="450" y="48" class="greeting" text-anchor="middle">¡Hola! Bienvenido a mi perfil</text>
    <text x="450" y="94" class="hero-name" text-anchor="middle">Kevin Rojas · @luunox</text>
    <text x="450" y="124" class="hero-role" text-anchor="middle">Full Stack Developer  ·  UI/UX  ·  IoT + IA  ·  Lima, Perú</text>

    <g transform="translate(178, 140)">
      <rect x="0" y="0" width="166" height="24" rx="12" fill="#141321" fill-opacity="0.78" stroke="#fe428e" stroke-opacity="0.55"/>
      <text x="83" y="16" class="pill-txt" text-anchor="middle">⚡ Self-Taught Dev</text>
      <rect x="180" y="0" width="184" height="24" rx="12" fill="#141321" fill-opacity="0.78" stroke="#a9fef7" stroke-opacity="0.5"/>
      <text x="272" y="16" class="pill-txt" text-anchor="middle">☸️ Learning Kubernetes</text>
      <rect x="378" y="0" width="166" height="24" rx="12" fill="#141321" fill-opacity="0.78" stroke="#f8d847" stroke-opacity="0.5"/>
      <text x="461" y="16" class="pill-txt" text-anchor="middle">💡 Tech with Purpose</text>
    </g>

    <text x="450" y="198" class="bio" text-anchor="middle">
      Soy <tspan class="b-pink">Kevin Rojas</tspan>, <tspan class="b-hi">Full Stack Developer</tspan> y diseñador autodidacta desde <tspan class="b-cyan">Lima, Perú 🇵🇪</tspan>.
    </text>
    <text x="450" y="222" class="bio" text-anchor="middle">
      Me apasiona unir el <tspan class="b-hi">desarrollo web</tspan>, <tspan class="b-hi">UI/UX</tspan>, <tspan class="b-hi">IoT</tspan> e <tspan class="b-hi">Inteligencia Artificial</tspan> para construir soluciones con impacto real.
    </text>
    <text x="450" y="246" class="bio" text-anchor="middle">
      Actualmente profundizo en <tspan class="b-cyan">Kubernetes ☸️</tspan> con la meta de crear tecnología que ayude a personas ciegas a volver a ver. 💡
    </text>

    ${dividerAt(274, 'div-beam1')}

    <!-- ==================== 2. TERMINAL PROFILE ==================== -->
    <g transform="translate(24, 304)">
      <g clip-path="url(#termClip)">
        <rect width="852" height="332" fill="#0d0c1c" fill-opacity="0.76"/>
        <rect class="scan" x="0" y="0" width="852" height="44" fill="url(#scanGrad)"/>
        <rect x="0" y="0" width="852" height="34" fill="#18162e" fill-opacity="0.92"/>
        <rect x="0" y="33" width="852" height="1.5" fill="url(#termTop)" opacity="0.65"/>
        <circle cx="20" cy="17" r="5" fill="#ff5f56"/>
        <circle cx="37" cy="17" r="5" fill="#ffbd2e"/>
        <circle cx="54" cy="17" r="5" fill="#27c93f"/>
        <text x="426" y="21" class="hdr" text-anchor="middle">kevin@luunox: ~/profile.yaml</text>
        <circle class="led" cx="776" cy="17" r="3.8" fill="#56d364"/>
        <text x="786" y="20.5" class="status">ONLINE</text>

        <g transform="translate(24, 60)">
          <text x="0" y="0" class="ln">01</text><text x="32" y="0"><tspan class="k">name</tspan><tspan class="p">: </tspan><tspan class="v">Kevin Rojas</tspan></text>
          <text x="0" y="21" class="ln">02</text><text x="32" y="21"><tspan class="k">located_in</tspan><tspan class="p">: </tspan><tspan class="v">Lima, Perú</tspan></text>
          <text x="0" y="42" class="ln">03</text><text x="32" y="42"><tspan class="k">current_job</tspan><tspan class="p">: </tspan><tspan class="v">Full Stack Developer</tspan></text>
          <text x="0" y="63" class="ln">04</text><text x="32" y="63"><tspan class="k">company</tspan><tspan class="p">: </tspan><tspan class="v">Luunox</tspan></text>
          <text x="0" y="84" class="ln">05</text><text x="32" y="84"><tspan class="k">education</tspan><tspan class="p">: [ </tspan><tspan class="s">"Self-Taught Developer and Designer"</tspan><tspan class="p"> ]</tspan></text>
          <text x="0" y="105" class="ln">06</text><text x="32" y="105"><tspan class="k">fields_of_interests</tspan><tspan class="p">: [ </tspan><tspan class="s">"UI/UX"</tspan><tspan class="p">, </tspan><tspan class="s">"IoT + IA"</tspan><tspan class="p">, </tspan><tspan class="s">"Data Science"</tspan><tspan class="p">, </tspan><tspan class="s">"Web Dev"</tspan><tspan class="p">, </tspan><tspan class="s">"Machine Learning"</tspan><tspan class="p"> ]</tspan></text>
          <text x="0" y="126" class="ln">07</text><text x="32" y="126"><tspan class="k">technical_background</tspan><tspan class="p">:</tspan></text>
          <text x="0" y="147" class="ln">08</text><text x="50" y="147"><tspan class="p">- </tspan><tspan class="s">"Full Stack Developer"</tspan></text>
          <text x="0" y="168" class="ln">09</text><text x="50" y="168"><tspan class="p">- </tspan><tspan class="s">"Intern - Internet Of Things"</tspan></text>
          <text x="0" y="189" class="ln">10</text><text x="50" y="189"><tspan class="p">- </tspan><tspan class="s">"Intern - Data Science &amp; Machine Learning in Python"</tspan></text>
          <text x="0" y="210" class="ln">11</text><text x="32" y="210"><tspan class="k">currently_learning</tspan><tspan class="p">: [ </tspan><tspan class="s">"Kubernetes"</tspan><tspan class="p"> ]</tspan></text>
          <text x="0" y="231" class="ln">12</text><text x="32" y="231"><tspan class="k">goals</tspan><tspan class="p">: [ </tspan><tspan class="s">"Create a project so blind people can see again."</tspan><tspan class="p"> ]</tspan></text>
          <text x="0" y="252" class="ln">13</text><text x="32" y="252"><tspan class="k">hobbies</tspan><tspan class="p">: [ </tspan><tspan class="s">"Gaming"</tspan><tspan class="p">, </tspan><tspan class="s">"Cinema"</tspan><tspan class="p">, </tspan><tspan class="s">"Basket"</tspan><tspan class="p">, </tspan><tspan class="s">"Art"</tspan><tspan class="p">, </tspan><tspan class="s">"Comedy"</tspan><tspan class="p"> ]</tspan><tspan class="k blink"> ▋</tspan></text>
        </g>
      </g>
      <rect x="0.5" y="0.5" width="851" height="331" rx="10" fill="none" stroke="#2b2847"/>
    </g>

    ${dividerAt(656, 'div-beam2')}

    <!-- ==================== 3. ESTADISTICAS ==================== -->
    <text x="26" y="694" class="sec-title">📊  Un poco de mis estadísticas</text>

    <!-- 3a. GitHub Stats Card (418x195) -->
    <g transform="translate(24, 710)">
      <rect x="0.5" y="0.5" width="417" height="194" rx="8" fill="#0f0e1e" fill-opacity="0.78" stroke="#2b2847"/>
      <text x="20" y="33" class="c-title">${escapeXml(PRIMARY_LOGIN)} · GitHub Stats</text>
      ${statRowsSvg}
      <g transform="translate(324, 94)">
        <circle cx="0" cy="0" r="57" fill="none" stroke="#2b2847" stroke-width="6.5"/>
        <circle cx="0" cy="0" r="57" fill="none" stroke="#fe428e" stroke-width="6.5" stroke-dasharray="286 358" stroke-linecap="round" transform="rotate(-90)"/>
        <text x="0" y="3" class="ring-val" text-anchor="middle">${escapeXml(formatCompact(totals.totalContributions))}</text>
        <text x="0" y="20" class="ring-sub" text-anchor="middle">Contribuciones</text>
      </g>
      <text x="400" y="182" class="c-footer" text-anchor="end">${escapeXml(footer)}</text>
    </g>

    <!-- 3b. Streak Card (418x195) -->
    <g transform="translate(458, 710)">
      <rect x="0.5" y="0.5" width="417" height="194" rx="8" fill="#0f0e1e" fill-opacity="0.78" stroke="#2b2847"/>
      <line x1="139" y1="28" x2="139" y2="167" stroke="#2b2847" stroke-width="1"/>
      <line x1="279" y1="28" x2="279" y2="167" stroke="#2b2847" stroke-width="1"/>

      <g transform="translate(69.5, 0)">
        <text x="0" y="78" class="k-num" text-anchor="middle">${escapeXml(formatNumber(streaks.totalContributions))}</text>
        <text x="0" y="106" class="k-head" text-anchor="middle">Total Contributions</text>
        <text x="0" y="128" class="k-range" text-anchor="middle">${escapeXml(totalRange)}</text>
      </g>

      <g transform="translate(209, 0)">
        <circle cx="0" cy="68" r="36" fill="none" stroke="#fb8c00" stroke-width="4.5"/>
        <circle cx="0" cy="32" r="9.5" fill="#121122"/>
        <path d="M0 22c2.4 3.3 4.8 5.2 4.8 8.2a4.8 4.8 0 1 1-9.6 0c0-2 1-3.8 2.3-5.2.2 1.3 1 2.1 1.9 2.3-.5-1.8-.2-3.5.6-5.3z" fill="#fb8c00"/>
        <text x="0" y="78" class="k-num-acc" text-anchor="middle">${escapeXml(formatNumber(streaks.currentStreak.length))}</text>
        <text x="0" y="128" class="k-head-acc" text-anchor="middle">Current Streak</text>
        <text x="0" y="148" class="k-range" text-anchor="middle">${escapeXml(currentRange)}</text>
      </g>

      <g transform="translate(348.5, 0)">
        <text x="0" y="78" class="k-num" text-anchor="middle">${escapeXml(formatNumber(streaks.longestStreak.length))}</text>
        <text x="0" y="106" class="k-head" text-anchor="middle">Longest Streak</text>
        <text x="0" y="128" class="k-range" text-anchor="middle">${escapeXml(longestRange)}</text>
      </g>
    </g>

    <!-- 3c. Most Used Languages (full-width 852x142) -->
    <g transform="translate(24, 922)">
      <rect x="0.5" y="0.5" width="851" height="141" rx="8" fill="#0f0e1e" fill-opacity="0.78" stroke="#2b2847"/>
      <text x="24" y="32" class="c-title">Most Used Languages</text>
      <text x="828" y="30" class="c-footer" text-anchor="end">${escapeXml(footer)}</text>
      <rect x="${langBarX}" y="${langBarY}" width="${langBarW}" height="${langBarH}" rx="6" fill="#2b2847"/>
      <g clip-path="url(#langBarClip)">
        ${langBarSegments}
      </g>
      ${langLegendSvg}
    </g>

    ${dividerAt(1082, 'div-beam1')}

    <!-- ==================== 4. GITHUB TROPHIES ==================== -->
    <text x="26" y="1120" class="sec-title">🏆  GitHub Trophies</text>
    <g transform="translate(24, 1136)">
      ${trophiesSvg}
    </g>

    ${dividerAt(1312, 'div-beam2')}

    <!-- ==================== 5. TECH STACK (67 ICONS) ==================== -->
    <text x="26" y="1350" class="sec-title">🚀  Algunas herramientas que he aprendido</text>
    <text x="874" y="1349" class="c-footer" text-anchor="end">${totalTechCount} tecnologías · ${safeTechCategories.length} categorías</text>
    ${techSectionsSvg}

    <!-- ==================== 6. ANIMATED COSMIC FOOTER ==================== -->
    <g class="w-back">
      <path d="M0,${wBackBase} C150,${wBackBase - 26} 300,${wBackBase + 26} 450,${wBackBase} C600,${wBackBase - 26} 750,${wBackBase + 26} 900,${wBackBase} C1050,${wBackBase - 26} 1200,${wBackBase + 26} 1350,${wBackBase} C1500,${wBackBase - 26} 1650,${wBackBase + 26} 1800,${wBackBase} L1800,${totalH} L0,${totalH} Z" fill="url(#waveG2)"/>
    </g>
    <g class="w-front">
      <path d="M0,${wFrontBase} C150,${wFrontBase + 22} 300,${wFrontBase - 22} 450,${wFrontBase} C600,${wFrontBase + 22} 750,${wFrontBase - 22} 900,${wFrontBase} C1050,${wFrontBase + 22} 1200,${wFrontBase - 22} 1350,${wFrontBase} C1500,${wFrontBase + 22} 1650,${wFrontBase - 22} 1800,${wFrontBase} L1800,${totalH} L0,${totalH} Z" fill="url(#waveG1)"/>
    </g>
    <text x="450" y="${totalH - 36}" class="f-txt" text-anchor="middle">✨ Gracias por visitar mi perfil · ¡Construyamos algo increíble juntos! ✨</text>
  </g>

  <rect x="0.5" y="0.5" width="899" height="${totalH - 1}" rx="14" fill="none" stroke="#2b2847"/>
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
  let earliestCreatedAt = null;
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
    if (acc.createdAt && (!earliestCreatedAt || acc.createdAt < earliestCreatedAt)) {
      earliestCreatedAt = acc.createdAt;
    }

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

  const yearsExp = earliestCreatedAt
    ? Math.max(1, Math.floor((Date.now() - new Date(earliestCreatedAt).getTime()) / (365.25 * 86400 * 1000)))
    : 1;

  const trophies = buildTrophies(totals, streaks, topLangs.length, yearsExp);
  const techCategories = JSON.parse(await readFile(resolve('.github/scripts/tech-icons.json'), 'utf8'));

  const statsSvg = renderStatsSvg(totals, accountStats.length, includesPrivate);
  const streakSvg = renderStreakSvg(streaks);
  const topLangsSvg = renderTopLangsSvg(topLangs, accountStats.length, includesPrivate);
  const trophies1Svg = renderTrophyGroupSvg(trophies.slice(0, 3), 'GitHub Trophies Row 1');
  const trophies2Svg = renderTrophyGroupSvg(trophies.slice(3, 6), 'GitHub Trophies Row 2');
  const dashboardSvg = renderProfileDashboardSvg(totals, streaks, topLangs, trophies, techCategories, accountStats.length, includesPrivate);

  const statsPath = resolve('assets/stats-card.svg');
  const streakPath = resolve('assets/streak-card.svg');
  const topLangsPath = resolve('assets/top-langs-card.svg');
  const trophies1Path = resolve('assets/trophies-1.svg');
  const trophies2Path = resolve('assets/trophies-2.svg');
  const dashboardPath = resolve('assets/profile-dashboard.svg');

  await mkdir(dirname(statsPath), { recursive: true });
  await writeFile(statsPath, statsSvg, 'utf8');
  await writeFile(streakPath, streakSvg, 'utf8');
  await writeFile(topLangsPath, topLangsSvg, 'utf8');
  await writeFile(trophies1Path, trophies1Svg, 'utf8');
  await writeFile(trophies2Path, trophies2Svg, 'utf8');
  await writeFile(dashboardPath, dashboardSvg, 'utf8');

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
      yearsExp,
    }),
  );
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
