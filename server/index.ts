import express, { Request, Response } from 'express';
import cors from 'cors';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { db, ManagerProfile, hashPassword, verifyPassword, generateToken, UserAccount, PlatformUserAccount, PlatformPushSubscription, PaymentSettings, ActivationCode, DatabaseSchema, DetailedAnalyticsData, PlatformCMSData, PlatformComment, PlatformResource, ArchiveStudyPack } from './db';

const require = createRequire(import.meta.url);
const webpush = require('web-push') as typeof import('web-push');
import {
  INITIAL_CALENDAR_EVENTS,
  INITIAL_HOMEWORKS,
  CLASS_TIMETABLE,
  INITIAL_OPPORTUNITIES,
  INITIAL_IDEAS,
  INITIAL_GREEN_LIGHT_CLUBS,
  INITIAL_STUDY_PODS,
} from '../src/campaign/data/campaignData';
import { calculateGameweekSquadPoints, calculatePlayerPoints } from '../src/engine/scoring';
import { applyTransferAccountingToManager } from '../src/engine/transferAccounting';
import { DEFAULT_SQUAD_PLAYER_IDS } from '../src/data/seedPlayers';
import { CLUBS } from '../src/data/clubs';
import { Player, PlayerStats, Fixture, Club } from '../src/types/fpl';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Enable reverse-proxy trust for Cloudflare / Render so client IPs are accurately resolved
app.set('trust proxy', true);

app.use(cors());
app.use('/api', (req: Request, res: Response, next: any) => {
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!acceptEnc.includes('gzip')) return next();

  const origJson = res.json.bind(res);
  const origSend = res.send.bind(res);
  res.json = ((body: any) => {
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 1024) {
        return origJson(body);
      }
      const gz = zlib.gzipSync(Buffer.from(jsonStr, 'utf-8'), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      return origSend(gz);
    } catch {
      return origJson(body);
    }
  }) as any;
  next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Moderator / Admin privilege designations
export const ADMIN_USERNAMES = ['theiulius', 'chaga', 'admin'];
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'adminpassword';
export const INITIAL_BUDGET = 55.0;

export function isUserAdmin(username?: string): boolean {
  if (!username) return false;
  const clean = username.trim().toLowerCase();
  if (ADMIN_USERNAMES.includes(clean)) return true;
  try {
    const data = db.getData();
    if (data?.users) {
      const u = Object.values(data.users).find((acc) => acc.username.toLowerCase() === clean);
      if (u && (u.role === 'admin' || Boolean(u.isAdmin))) return true;
    }
  } catch (e) {}
  return false;
}

// 1. Health check
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Helper to get actual client IP behind Cloudflare and Render proxies
export function getClientIp(req: Request): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();

  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();

  const xForwarded = req.headers['x-forwarded-for'];
  if (typeof xForwarded === 'string' && xForwarded.trim()) {
    const parts = xForwarded.split(',');
    if (parts[0] && parts[0].trim()) return parts[0].trim();
  }
  if (Array.isArray(xForwarded) && xForwarded.length > 0) {
    return xForwarded[0].trim();
  }

  if (req.ip) return req.ip;
  return req.socket?.remoteAddress || '127.0.0.1';
}

// Helper to register unique client IP hash (GDPR/privacy-safe SHA-256 for mathematical uniqueness)
export function registerClientIp(a: DetailedAnalyticsData, req: Request): boolean {
  try {
    const rawIp = getClientIp(req);
    // Hash IP using SHA-256 for privacy while guaranteeing exact unique count
    const ipHash = crypto.createHash('sha256').update(rawIp).digest('hex').substring(0, 16);
    if (!a.uniqueIps) a.uniqueIps = [];
    if (!a.uniqueIps.includes(ipHash)) {
      a.uniqueIps.push(ipHash);
      a.uniqueIpsCount = a.uniqueIps.length;
      return true;
    }
    a.uniqueIpsCount = Math.max(a.uniqueIpsCount || 0, a.uniqueIps.length, 1);
  } catch (e) {
    console.warn('[Analytics IP Registration Error]', e);
  }
  return false;
}

// Helper to initialize and sanitize detailed analytics structure
function initAnalytics(data: DatabaseSchema): DetailedAnalyticsData {
  if (!data.analytics) {
    data.analytics = { visits: 1, quizClicks: 1 };
  }
  const a = data.analytics;
  a.visits = a.visits || 1;
  a.uniqueIps = a.uniqueIps || [];
  a.uniqueIpsCount = Math.max(a.uniqueIpsCount || 0, a.uniqueIps.length, 1);
  a.quizClicks = a.quizClicks || 1;
  a.lastUpdated = a.lastUpdated || new Date().toISOString();
  a.tabClicks = a.tabClicks || { overview: 0, poem: 0, analysis: 0, quiz: 0, open: 0, flashcards: 0 };
  a.topicViews = a.topicViews || { 'edemi': 0, 'visac-gsurt': 0, 'vah-droni': 0, 'gogcha': 0, 'sagamo': 0, 'tamar-mefe': 0 };
  a.tests = a.tests || { totalAnswered: 0, correctAnswers: 0, incorrectAnswers: 0, quizzesCompleted: 0, byTopic: {} };
  a.openQuestions = a.openQuestions || {
    totalSubmitted: 0,
    meaningfulSubmissions: 0,
    totalWords: 0,
    averageWordCount: 0,
    statusBreakdown: { correct: 0, partial: 0, needs_work: 0 },
    byTopic: {}
  };
  a.podcastStats = a.podcastStats || {
    totalPlays: 0,
    totalCompletes: 0,
    totalSeconds: 0,
    averageSeconds: 0,
    milestones: { reached25: 0, reached50: 0, reached75: 0, reached100: 0 },
    byEpisode: {}
  };
  a.videoStats = a.videoStats || {
    totalPlays: 0,
    totalCompletes: 0,
    totalSeconds: 0,
    averageSeconds: 0,
    milestones: { reached25: 0, reached50: 0, reached75: 0, reached100: 0 },
    byVideo: {}
  };
  return a;
}

// 1b. Live Platform Analytics synced directly to GitHub data branch
app.get('/api/analytics', (req: Request, res: Response) => {
  const data = db.getData();
  const analytics = initAnalytics(data);
  const isNew = registerClientIp(analytics, req);
  if (isNew) {
    db.saveSilent();
  }
  res.json(analytics);
});

app.post('/api/analytics/visit', (req: Request, res: Response) => {
  const data = db.getData();
  const a = initAnalytics(data);
  a.visits = (a.visits || 0) + 1;
  registerClientIp(a, req);
  a.lastUpdated = new Date().toISOString();
  db.saveSilent();
  scheduleAutoSyncToGitHub('Analytics: new site visit', false, 120000);
  res.json(a);
});

app.post('/api/analytics/quiz-click', (req: Request, res: Response) => {
  const data = db.getData();
  const a = initAnalytics(data);
  a.quizClicks = (a.quizClicks || 0) + 1;
  registerClientIp(a, req);
  a.lastUpdated = new Date().toISOString();
  db.saveSilent();
  scheduleAutoSyncToGitHub('Analytics: quiz click', false, 120000);
  res.json(a);
});

app.post('/api/analytics/event', (req: Request, res: Response) => {
  const data = db.getData();
  const a = initAnalytics(data);
  registerClientIp(a, req);
  const { event, payload } = req.body || {};

  try {
    if (event === 'tab_click' && payload?.tab) {
      if (!a.tabClicks) a.tabClicks = {};
      a.tabClicks[payload.tab] = (a.tabClicks[payload.tab] || 0) + 1;
    } else if (event === 'topic_view' && payload?.topicId) {
      if (!a.topicViews) a.topicViews = {};
      a.topicViews[payload.topicId] = (a.topicViews[payload.topicId] || 0) + 1;
    } else if (event === 'test_answer') {
      if (!a.tests) a.tests = { totalAnswered: 0, correctAnswers: 0, incorrectAnswers: 0, quizzesCompleted: 0 };
      a.tests.totalAnswered += 1;
      if (payload?.isCorrect) {
        a.tests.correctAnswers += 1;
      } else {
        a.tests.incorrectAnswers += 1;
      }
      if (payload?.topicId) {
        if (!a.tests.byTopic) a.tests.byTopic = {};
        const t = a.tests.byTopic[payload.topicId] || { answered: 0, correct: 0 };
        t.answered += 1;
        if (payload.isCorrect) t.correct += 1;
        a.tests.byTopic[payload.topicId] = t;
      }
    } else if (event === 'quiz_complete') {
      if (!a.tests) a.tests = { totalAnswered: 0, correctAnswers: 0, incorrectAnswers: 0, quizzesCompleted: 0 };
      a.tests.quizzesCompleted += 1;
    } else if (event === 'open_question_submit') {
      if (!a.openQuestions) {
        a.openQuestions = {
          totalSubmitted: 0,
          meaningfulSubmissions: 0,
          totalWords: 0,
          averageWordCount: 0,
          statusBreakdown: { correct: 0, partial: 0, needs_work: 0 },
          byTopic: {}
        };
      }
      const w = typeof payload?.wordCount === 'number' ? Math.max(0, payload.wordCount) : 0;
      a.openQuestions.totalSubmitted += 1;
      a.openQuestions.totalWords += w;
      a.openQuestions.averageWordCount = Math.round(a.openQuestions.totalWords / a.openQuestions.totalSubmitted);
      if (w >= 10) {
        a.openQuestions.meaningfulSubmissions += 1;
      }
      const st = payload?.status;
      if (st && a.openQuestions.statusBreakdown && st in a.openQuestions.statusBreakdown) {
        (a.openQuestions.statusBreakdown as any)[st] += 1;
      }
      if (payload?.topicId) {
        if (!a.openQuestions.byTopic) a.openQuestions.byTopic = {};
        a.openQuestions.byTopic[payload.topicId] = (a.openQuestions.byTopic[payload.topicId] || 0) + 1;
      }
    } else if (event === 'podcast_progress') {
      if (!a.podcastStats) {
        a.podcastStats = {
          totalPlays: 0,
          totalCompletes: 0,
          totalSeconds: 0,
          averageSeconds: 0,
          milestones: { reached25: 0, reached50: 0, reached75: 0, reached100: 0 },
          byEpisode: {}
        };
      }
      const sec = typeof payload?.seconds === 'number' ? Math.max(0, payload.seconds) : 0;
      const isNew = Boolean(payload?.isNewPlay);
      const ep = payload?.episode || 'general';

      if (isNew) a.podcastStats.totalPlays += 1;
      if (sec > 0) a.podcastStats.totalSeconds += sec;
      if (a.podcastStats.totalPlays > 0) {
        a.podcastStats.averageSeconds = Math.round(a.podcastStats.totalSeconds / a.podcastStats.totalPlays);
      }
      if (payload?.milestone === 25 && a.podcastStats.milestones) a.podcastStats.milestones.reached25 += 1;
      if (payload?.milestone === 50 && a.podcastStats.milestones) a.podcastStats.milestones.reached50 += 1;
      if (payload?.milestone === 75 && a.podcastStats.milestones) a.podcastStats.milestones.reached75 += 1;
      if ((payload?.completed || payload?.milestone === 100) && a.podcastStats.milestones) {
        a.podcastStats.milestones.reached100 += 1;
        a.podcastStats.totalCompletes += 1;
      }
      if (!a.podcastStats.byEpisode) a.podcastStats.byEpisode = {};
      const eStat = a.podcastStats.byEpisode[ep] || { plays: 0, completes: 0, totalSeconds: 0 };
      if (isNew) eStat.plays += 1;
      eStat.totalSeconds += sec;
      if (payload?.completed) eStat.completes += 1;
      a.podcastStats.byEpisode[ep] = eStat;
    } else if (event === 'video_progress') {
      if (!a.videoStats) {
        a.videoStats = {
          totalPlays: 0,
          totalCompletes: 0,
          totalSeconds: 0,
          averageSeconds: 0,
          milestones: { reached25: 0, reached50: 0, reached75: 0, reached100: 0 },
          byVideo: {}
        };
      }
      const sec = typeof payload?.seconds === 'number' ? Math.max(0, payload.seconds) : 0;
      const isNew = Boolean(payload?.isNewPlay);
      const vid = payload?.video || 'general';

      if (isNew) a.videoStats.totalPlays += 1;
      if (sec > 0) a.videoStats.totalSeconds += sec;
      if (a.videoStats.totalPlays > 0) {
        a.videoStats.averageSeconds = Math.round(a.videoStats.totalSeconds / a.videoStats.totalPlays);
      }
      if (payload?.milestone === 25 && a.videoStats.milestones) a.videoStats.milestones.reached25 += 1;
      if (payload?.milestone === 50 && a.videoStats.milestones) a.videoStats.milestones.reached50 += 1;
      if (payload?.milestone === 75 && a.videoStats.milestones) a.videoStats.milestones.reached75 += 1;
      if ((payload?.completed || payload?.milestone === 100) && a.videoStats.milestones) {
        a.videoStats.milestones.reached100 += 1;
        a.videoStats.totalCompletes += 1;
      }
      if (!a.videoStats.byVideo) a.videoStats.byVideo = {};
      const vStat = a.videoStats.byVideo[vid] || { plays: 0, completes: 0, totalSeconds: 0 };
      if (isNew) vStat.plays += 1;
      vStat.totalSeconds += sec;
      if (payload?.completed) vStat.completes += 1;
      a.videoStats.byVideo[vid] = vStat;
    }

    a.lastUpdated = new Date().toISOString();
    db.saveSilent();
    scheduleAutoSyncToGitHub('Analytics event: ' + (event || 'unknown'), false, 120000);
  } catch (err) {
    console.error('[Analytics Event Error]', err);
  }

  res.json(a);
});

function isDeadlinePassed(data: any): boolean {
  if (!data.deadline || !data.deadline.deadlineTime) return false;
  return new Date() >= new Date(data.deadline.deadlineTime);
}

export function isManagerLineupUnlocked(manager: any, data: any): boolean {
  if (!manager) return false;
  const isExplicit = Boolean(manager.isLineupUnlocked || manager.squad?.isLineupUnlocked);
  const until = manager.unlockedUntil || manager.squad?.unlockedUntil;
  if (until) {
    if (new Date() < new Date(until)) return true;
    return false; // Timer expired
  }
  return isExplicit;
}

function isLineupsVisibleForPublic(data: any): boolean {
  const mode = data.lineupVisibility || 'auto';
  if (mode === 'always_show') return true;
  if (mode === 'always_hide') return false;
  return isDeadlinePassed(data);
}

// 2. Fetch Global State + Specific Manager Squad
app.get('/api/state', (req: Request, res: Response) => {
  const data = db.getData();
  const managerId = req.query.managerId as string | undefined;
  let manager: ManagerProfile | null = null;

  if (managerId) {
    if (data.managers[managerId]) {
      manager = data.managers[managerId];
    } else if (data.users?.[managerId]) {
      const user = data.users[managerId];
      manager = {
        id: user.id,
        managerName: user.managerName,
        teamName: user.teamName,
        squad: {
          teamName: user.teamName,
          managerName: user.managerName,
          players: [],
          bank: INITIAL_BUDGET,
          freeTransfers: 1,
          transfersMadeThisGW: 0,
          activeChip: null,
          usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
          accumulatedTransferPenalties: 0,
          gwTransferPenalties: {},
          gameweekSquads: {},
          gameweekChips: {},
        },
        joinedAt: new Date().toISOString(),
      };
      data.managers[user.id] = manager;
      db.save();
    }
  }

  recalculateAllManagersLeaguePoints(data);

  // 1. Approved managers filtering (Task 1)
  const allUsersList = Object.values(data.users || {});
  const approvedUsers = allUsersList.filter(
    (u: any) => isUserAdmin(u.username) || u.role === 'admin' || Boolean(u.isApproved)
  );
  const approvedUserIds = new Set(approvedUsers.map((u: any) => u.id));

  // Registered managers count: ONLY approved users (who paid and can play)
  const registeredManagersCount = allUsersList.length > 0
    ? approvedUsers.length
    : Object.values(data.managers || {}).length;

  const managersList = Object.values(data.managers).map((m) => {
    const user = data.users?.[m.id];
    return {
      id: m.id,
      managerName: m.managerName,
      teamName: m.teamName,
      isApproved: user ? (isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isApproved)) : false,
      isAdmin: user ? (isUserAdmin(user.username) || user.role === 'admin') : false,
      isLineupUnlocked: isManagerLineupUnlocked(m, data),
      unlockedUntil: m.unlockedUntil || m.squad?.unlockedUntil || null,
    };
  });

  // 2. Dynamic Player Ownership Calculation (Task 2)
  const eligibleManagers = Object.values(data.managers || {}).filter((m: any) => {
    if (allUsersList.length > 0) {
      return approvedUserIds.has(m.id);
    }
    return true;
  });
  const totalEligible = eligibleManagers.length || 1;

  const playerOwnership: Record<string, {
    percent: number;
    count: number;
    managers: Array<{ id: string; managerName: string; teamName: string; isCaptain?: boolean; isViceCaptain?: boolean }>;
  }> = {};

  eligibleManagers.forEach((m: any) => {
    const squadPlayers = Array.isArray(m.squad?.players) ? m.squad.players : [];
    squadPlayers.forEach((sp: any) => {
      if (!playerOwnership[sp.playerId]) {
        playerOwnership[sp.playerId] = { percent: 0, count: 0, managers: [] };
      }
      playerOwnership[sp.playerId].count += 1;
      playerOwnership[sp.playerId].managers.push({
        id: m.id,
        managerName: m.managerName,
        teamName: m.teamName,
        isCaptain: Boolean(sp.isCaptain),
        isViceCaptain: Boolean(sp.isViceCaptain),
      });
    });
  });

  Object.keys(data.players || {}).forEach((pid) => {
    const info = playerOwnership[pid];
    if (info) {
      info.percent = Math.round((info.count / totalEligible) * 100);
      data.players[pid].selectedByPercent = info.percent;
    } else {
      data.players[pid].selectedByPercent = 0;
    }
  });

  // 3. Lineup Visibility & Deadline (Task 3)
  const publicLineupsVisible = isLineupsVisibleForPublic(data);
  const lineupVisibilityMode = data.lineupVisibility || 'auto';

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const usernameHeader = req.headers['x-auth-username']
    ? decodeURIComponent(req.headers['x-auth-username'] as string).trim().toLowerCase()
    : ((req.headers['x-username'] as string)?.trim().toLowerCase() || null);
  const requestingUser = token ? Object.values(data.users || {}).find((u: any) => u.token === token) : null;
  const queriedUser = managerId ? data.users?.[managerId] : null;
  const activeUser = requestingUser || queriedUser;
  const isApproved = activeUser ? (isUserAdmin(activeUser.username) || Boolean(activeUser.isApproved)) : false;
  const isAdmin = (activeUser ? (isUserAdmin(activeUser.username) || activeUser.role === 'admin' || Boolean(activeUser.isAdmin)) : false)
    || (usernameHeader ? isUserAdmin(usernameHeader) : false);

  const sanitizedLeagues = (publicLineupsVisible || isAdmin)
    ? data.leagues
    : (data.leagues || []).map((l: any) => ({
        ...l,
        members: (l.members || []).map((m: any) => ({
          ...m,
          lineup: m.id === managerId ? m.lineup : [],
        })),
      }));

  res.json({
    currentGW: data.currentGW,
    players: data.players,
    clubs: data.clubs || CLUBS,
    fixtures: data.fixtures,
    leagues: sanitizedLeagues,
    managers: managersList,
    registeredManagersCount,
    playerOwnership,
    lineupVisibility: lineupVisibilityMode,
    isLineupsVisible: publicLineupsVisible,
    activeManager: manager ? {
      ...manager,
      isLineupUnlocked: isManagerLineupUnlocked(manager, data),
      unlockedUntil: manager.unlockedUntil || manager.squad?.unlockedUntil || null,
      squad: {
        ...manager.squad,
        isLineupUnlocked: isManagerLineupUnlocked(manager, data),
        unlockedUntil: manager.unlockedUntil || manager.squad?.unlockedUntil || null,
      },
    } : null,
    currentUserApproved: isApproved,
    deadline: data.deadline || null,
    paymentSettings: {
      bogLink: data.paymentSettings?.bogLink || 'https://egreve.bog.ge/KCL26_charity',
      tbcLink: data.paymentSettings?.tbcLink || '',
      entryFeeGEL: data.paymentSettings?.entryFeeGEL || 3,
      requireActivationCode: Boolean(data.paymentSettings?.requireActivationCode),
    },
    pendingPhotos: data.pendingPhotos || [],
  });
});

// 2b. Fetch a Specific Manager Profile, Squad, and Live Calculated Points
app.get('/api/manager/:id', (req: Request, res: Response) => {
  const managerId = req.params.id;
  const data = db.getData();

  let manager = data.managers[managerId];
  if (!manager) {
    // Check if it's one of the league members
    const leagueMember = data.leagues.flatMap((l) => l.members).find((m) => m.id === managerId);
    if (leagueMember) {
      manager = {
        id: leagueMember.id,
        managerName: leagueMember.managerName,
        teamName: leagueMember.teamName,
        squad: {
          teamName: leagueMember.teamName,
          managerName: leagueMember.managerName,
          players: [],
          bank: INITIAL_BUDGET,
          freeTransfers: 1,
          transfersMadeThisGW: 0,
          activeChip: null,
          usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
          accumulatedTransferPenalties: 0,
          gwTransferPenalties: {},
          gameweekSquads: {},
          gameweekChips: {},
        },
        joinedAt: new Date().toISOString(),
      };
    }
  }

  if (!manager) {
    return res.status(404).json({ error: 'Manager not found' });
  }

  // Check if viewing other manager lineups is allowed
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const usernameHeader = req.headers['x-auth-username']
    ? decodeURIComponent(req.headers['x-auth-username'] as string).trim().toLowerCase()
    : ((req.headers['x-username'] as string)?.trim().toLowerCase() || null);
  const requestingUser = token ? Object.values(data.users || {}).find((u: any) => u.token === token) : null;
  const isAdmin = (requestingUser ? (isUserAdmin(requestingUser.username) || requestingUser.role === 'admin' || Boolean(requestingUser.isAdmin)) : false)
    || (usernameHeader ? isUserAdmin(usernameHeader) : false);
  const isSelf = requestingUser ? requestingUser.id === managerId : false;

  const publicVisible = isLineupsVisibleForPublic(data);

  if (!isSelf && !publicVisible && !isAdmin) {
    return res.json({
      success: true,
      manager: {
        id: manager.id,
        managerName: manager.managerName,
        teamName: manager.teamName,
        squad: {
          teamName: manager.squad.teamName,
          managerName: manager.squad.managerName,
          players: [],
          bank: manager.squad.bank,
          freeTransfers: manager.squad.freeTransfers,
          transfersMadeThisGW: manager.squad.transfersMadeThisGW,
          activeChip: null,
          usedChips: manager.squad.usedChips,
        },
        joinedAt: manager.joinedAt,
      },
      calculationResult: null,
      currentGW: data.currentGW,
      isLineupHidden: true,
    });
  }

  const squadForCalc = (manager.squad.gameweekSquads && manager.squad.gameweekSquads[data.currentGW])
    ? manager.squad.gameweekSquads[data.currentGW]
    : manager.squad.players;
  const chipForCalc = (manager.squad.gameweekChips && manager.squad.gameweekChips[data.currentGW] !== undefined)
    ? manager.squad.gameweekChips[data.currentGW]
    : manager.squad.activeChip;

  const calc = calculateGameweekSquadPoints(
    squadForCalc,
    data.players,
    data.currentGW,
    chipForCalc,
    0,
    1,
    data.fixtures
  );

  res.json({
    success: true,
    manager: {
      ...manager,
      isLineupUnlocked: isManagerLineupUnlocked(manager, data),
      unlockedUntil: manager.unlockedUntil || manager.squad?.unlockedUntil || null,
      squad: {
        ...manager.squad,
        isLineupUnlocked: isManagerLineupUnlocked(manager, data),
        unlockedUntil: manager.unlockedUntil || manager.squad?.unlockedUntil || null,
      },
    },
    calculationResult: calc,
    currentGW: data.currentGW,
    isLineupHidden: false,
  });
});

// --- AUTHENTICATION & SEPARATE ACCOUNTS ---

// Register Account with Password (Supports 3 GEL Charity BOG/TBC Activation Codes)
app.post('/api/auth/register', async (req: Request, res: Response) => {
  const { username, email, password, managerName, teamName, activationCode } = req.body;

  if (!username || !password || !managerName || !teamName) {
    return res.status(400).json({ error: 'Username, password, manager name and team name are required' });
  }

  if (password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  }

  // In-memory data is the live source of truth
  const data = db.getData();
  if (!data.users) data.users = {};

  // Check Activation Code requirement
  const requireActivation = Boolean(data.paymentSettings?.requireActivationCode);
  const cleanCode = (activationCode || '').trim().toUpperCase();
  let matchedCodeObj: any = null;

  if (requireActivation || cleanCode) {
    if (!cleanCode) {
      return res.status(400).json({
        error: `A ${data.paymentSettings?.entryFeeGEL || 3} ₾ entry activation code is required. Please pay via Bank of Georgia or TBC Bank to get your code.`,
      });
    }
    matchedCodeObj = (data.activationCodes || []).find((c: any) => c.code.toUpperCase() === cleanCode);
    if (!matchedCodeObj) {
      return res.status(400).json({
        error: 'Invalid activation code. Please verify the code or contact tournament admins.',
      });
    }
    if (matchedCodeObj.isUsed) {
      return res.status(400).json({
        error: 'This activation code has already been redeemed by another manager.',
      });
    }
  }

  const cleanUser = username.trim().toLowerCase();
  const cleanEmail = (email || `${cleanUser}@fantasy.pl`).trim().toLowerCase();

  // Check username uniqueness
  const existingUser = Object.values(data.users).find(
    (u) => u.username.toLowerCase() === cleanUser || (u.email && u.email.toLowerCase() === cleanEmail)
  );

  if (existingUser) {
    return res.status(400).json({ error: 'Username or email is already taken' });
  }

  const id = 'user_' + Date.now();
  const pwd = hashPassword(password);
  const token = generateToken();
  const isAdmin = isUserAdmin(cleanUser);
  const isApproved = isAdmin; // Admins are automatically approved; regular users wait for admin approval

  const newUser: UserAccount = {
    id,
    username: cleanUser,
    email: cleanEmail,
    passwordHash: pwd.hash,
    salt: pwd.salt,
    managerName: managerName.trim(),
    teamName: teamName.trim(),
    token,
    createdAt: new Date().toISOString(),
    role: isAdmin ? 'admin' : 'user',
    isAdmin,
    isApproved,
    grade: req.body.grade || '',
    parallel: req.body.parallel || '',
    realName: (req.body.realName || '').trim(),
    showRealNamePublicly: req.body.showRealNamePublicly !== undefined ? Boolean(req.body.showRealNamePublicly) : true,
  };

  const newManager: ManagerProfile = {
    id,
    managerName: managerName.trim(),
    teamName: teamName.trim(),
    grade: newUser.grade,
    parallel: newUser.parallel,
    realName: newUser.realName,
    showRealNamePublicly: newUser.showRealNamePublicly,
    squad: {
      teamName: teamName.trim(),
      managerName: managerName.trim(),
      players: [],
      bank: INITIAL_BUDGET,
      freeTransfers: 1,
      transfersMadeThisGW: 0,
      activeChip: null,
      usedChips: {
        triple_captain: false,
        bench_boost: false,
        wildcard: false,
      },
    },
    joinedAt: new Date().toISOString(),
  };

  data.users[id] = newUser;
  data.managers[id] = newManager;

  if (Array.isArray(data.deletedUserIds)) {
    data.deletedUserIds = data.deletedUserIds.filter((did) => did !== id);
  }

  // Mark activation code as redeemed
  if (matchedCodeObj) {
    matchedCodeObj.isUsed = true;
    matchedCodeObj.usedBy = cleanUser;
    matchedCodeObj.usedAt = new Date().toISOString();
  }

  // Add to Global League
  const globalLeague = data.leagues.find((l) => l.isGlobal);
  if (globalLeague) {
    globalLeague.members.push({
      id,
      managerName: newManager.managerName,
      teamName: newManager.teamName,
      totalPoints: 0,
      gwPoints: 0,
      rank: globalLeague.members.length + 1,
      previousRank: globalLeague.members.length + 1,
      grade: newUser.grade,
      parallel: newUser.parallel,
      realName: newUser.realName,
      showRealNamePublicly: newUser.showRealNamePublicly,
    });
  }

  db.save();
  scheduleAutoSyncToGitHub(`New user registered: @${cleanUser}`);

  res.json({
    success: true,
    token,
    user: {
      id: newUser.id,
      username: newUser.username,
      email: newUser.email,
      managerName: newUser.managerName,
      teamName: newUser.teamName,
      role: newUser.role,
      isAdmin: newUser.isAdmin,
      isApproved: newUser.isApproved,
      grade: newUser.grade,
      parallel: newUser.parallel,
      realName: newUser.realName,
      showRealNamePublicly: newUser.showRealNamePublicly,
    },
    squad: newManager.squad,
  });
});

// Helper: match user by username, email, manager name, team name, or known typo aliases
export function findUserByLogin(loginInput: string, users: Record<string, UserAccount>): UserAccount | undefined {
  if (!users || !loginInput) return undefined;
  const clean = loginInput.trim().toLowerCase();
  if (!clean) return undefined;

  // 1. Direct username or email match
  let found = Object.values(users).find(
    (u) =>
      (u.username && u.username.toLowerCase() === clean) ||
      (u.email && u.email.toLowerCase() === clean)
  );
  if (found) return found;

  // 2. Manager name or team name match (case-insensitive)
  found = Object.values(users).find(
    (u) =>
      (u.managerName && u.managerName.toLowerCase() === clean) ||
      (u.teamName && u.teamName.toLowerCase() === clean)
  );
  if (found) return found;

  // 3. Typo/alias tolerance (e.g. axali <-> axalli)
  found = Object.values(users).find((u) => {
    const uName = (u.username || '').toLowerCase();
    const uEmail = (u.email || '').toLowerCase();
    if (
      (clean === 'axali' && (uName === 'axalli' || uEmail.startsWith('axalli'))) ||
      (clean === 'axalli' && (uName === 'axali' || uEmail.startsWith('axali'))) ||
      (clean.startsWith('axalli') && uName === 'axali') ||
      (clean.startsWith('axali') && uName === 'axalli')
    ) {
      return true;
    }
    return false;
  });
  if (found) return found;

  // 4. Exact user ID match
  if (users[clean]) return users[clean];

  return undefined;
}

// Log In with Username/Email & Password (with on-demand GitHub sync fallback)
app.post('/api/auth/login', async (req: Request, res: Response) => {
  const { login, password } = req.body;
  if (!login || !password) {
    return res.status(400).json({ error: 'Login and password are required' });
  }

  let data = db.getData();
  if (!data.users) data.users = {};

  let user = findUserByLogin(login, data.users);

  // If user not found in local memory, immediately sync with latest GitHub database
  if (!user) {
    try {
      console.log(`[Auth Login] User "${login}" not found in local cache. Syncing latest data from GitHub...`);
      await syncDatabaseFromGitHub();
      data = db.getData();
      user = findUserByLogin(login, data.users || {});
    } catch (e) {
      console.warn('[Auth Login] GitHub fallback sync error:', e);
    }
  }

  if (!user) {
    return res.status(401).json({ error: 'Account not found. Please register.' });
  }

  const isValid = verifyPassword(password, user.passwordHash, user.salt);
  if (!isValid) {
    return res.status(401).json({ error: 'Incorrect password.' });
  }

  const token = generateToken();
  user.token = token;
  db.save();

  let manager = data.managers[user.id];
  if (!manager) {
    manager = {
      id: user.id,
      managerName: user.managerName,
      teamName: user.teamName,
      squad: {
        teamName: user.teamName,
        managerName: user.managerName,
        players: [],
        bank: INITIAL_BUDGET,
        freeTransfers: 1,
        transfersMadeThisGW: 0,
        activeChip: null,
        usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
      },
      joinedAt: new Date().toISOString(),
    };
    data.managers[user.id] = manager;
    db.save();
  }

  const isAdmin = isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isAdmin);
  const isApproved = isAdmin || Boolean(user.isApproved);

  res.json({
    success: true,
    token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      managerName: user.managerName,
      teamName: user.teamName,
      role: isAdmin ? 'admin' : (user.role === 'ref' || user.isReferee ? 'ref' : 'user'),
      isAdmin,
      isReferee: Boolean(user.role === 'ref' || user.isReferee),
      isApproved,
      grade: user.grade,
      parallel: user.parallel,
      realName: user.realName,
      showRealNamePublicly: user.showRealNamePublicly,
    },
    squad: manager.squad,
  });
});

// Check Session / Current Logged In User
app.get('/api/auth/me', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.substring(7)
    : (req.query.token as string);

  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }

  let data = db.getData();
  if (!data.users) data.users = {};

  let user = Object.values(data.users).find((u) => u.token === token);
  if (!user) {
    try {
      await syncDatabaseFromGitHub();
      data = db.getData();
      user = Object.values(data.users || {}).find((u) => u.token === token);
    } catch (e) {
      // Non-blocking fallback
    }
  }

  if (!user) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }

  let manager = data.managers[user.id];
  if (!manager) {
    manager = {
      id: user.id,
      managerName: user.managerName,
      teamName: user.teamName,
      squad: {
        teamName: user.teamName,
        managerName: user.managerName,
        players: [],
        bank: INITIAL_BUDGET,
        freeTransfers: 1,
        transfersMadeThisGW: 0,
        activeChip: null,
        usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
      },
      joinedAt: new Date().toISOString(),
    };
    data.managers[user.id] = manager;
    db.save();
  }

  const isAdmin = isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isAdmin);
  const isApproved = isAdmin || Boolean(user.isApproved);

  res.json({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      managerName: user.managerName,
      teamName: user.teamName,
      role: isAdmin ? 'admin' : (user.role === 'ref' || user.isReferee ? 'ref' : 'user'),
      isAdmin,
      isReferee: Boolean(user.role === 'ref' || user.isReferee),
      isApproved,
      grade: user.grade,
      parallel: user.parallel,
      realName: user.realName,
      showRealNamePublicly: user.showRealNamePublicly,
    },
    squad: manager.squad,
  });
});

// Log Out
app.post('/api/auth/logout', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : req.body.token;

  if (token) {
    const data = db.getData();
    if (data.users) {
      const user = Object.values(data.users).find((u) => u.token === token);
      if (user) {
        user.token = undefined;
        db.save();
      }
    }
  }

  res.json({ success: true });
});

// Update Student Profile (Grade, Parallel, Real Name & Public Visibility)
app.post('/api/user/profile', (req: Request, res: Response) => {
  const { grade, parallel, firstName, lastName, realName, showRealNamePublicly } = req.body;
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : (req.body.token as string);
  const authUsername = (req.headers['x-auth-username'] as string) || '';

  const data = db.getData();
  if (!data.users) data.users = {};

  let user: UserAccount | undefined;
  if (token) {
    user = Object.values(data.users).find((u) => u.token === token);
  }
  if (!user && authUsername) {
    user = Object.values(data.users).find((u) => u.username.toLowerCase() === authUsername.toLowerCase());
  }
  if (!user && req.body.userId) {
    user = data.users[req.body.userId];
  }

  if (!user) {
    return res.status(401).json({ error: 'User not authenticated' });
  }

  const finalRealName = (realName || `${firstName || ''} ${lastName || ''}`).trim();
  const cleanGrade = (grade || '').trim();
  const cleanParallel = (parallel || '').trim();
  const cleanShowPublic = showRealNamePublicly === undefined ? true : Boolean(showRealNamePublicly);

  if (!cleanGrade || !cleanParallel || !finalRealName) {
    return res.status(400).json({ error: 'Grade, parallel, and full name are required' });
  }

  user.grade = cleanGrade;
  user.parallel = cleanParallel;
  user.realName = finalRealName;
  user.showRealNamePublicly = cleanShowPublic;

  // Also update in manager profile
  if (data.managers && data.managers[user.id]) {
    const m = data.managers[user.id];
    m.grade = cleanGrade;
    m.parallel = cleanParallel;
    m.realName = finalRealName;
    m.showRealNamePublicly = cleanShowPublic;
  }

  // Also update in all leagues
  (data.leagues || []).forEach((l: any) => {
    const member = l.members?.find((mem: any) => mem.id === user!.id);
    if (member) {
      member.grade = cleanGrade;
      member.parallel = cleanParallel;
      member.realName = finalRealName;
      member.showRealNamePublicly = cleanShowPublic;
    }
  });

  db.save();
  scheduleAutoSyncToGitHub(`Updated school profile for @${user.username} (${cleanGrade}/${cleanParallel} ${finalRealName})`);

  const isAdmin = isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isAdmin);
  const isApproved = isAdmin || Boolean(user.isApproved);

  return res.json({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      managerName: user.managerName,
      teamName: user.teamName,
      role: isAdmin ? 'admin' : 'user',
      isAdmin,
      isApproved,
      grade: user.grade,
      parallel: user.parallel,
      realName: user.realName,
      showRealNamePublicly: user.showRealNamePublicly,
    },
  });
});

// Admin Developer Authentication (Server-Side verification)
app.post('/api/admin/login', (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : req.body.token;

  // 1. Direct authorization if user token belongs to a designated moderator
  const data = db.getData();
  if (token && data.users) {
    const user = Object.values(data.users).find((u) => u.token === token);
    if (user && (isUserAdmin(user.username) || user.role === 'admin')) {
      return res.json({
        success: true,
        token,
        user: { username: user.username, role: 'admin', isAdmin: true },
      });
    }
  }

  // 2. Fallback to PIN / Root password
  const password = req.body.password || req.body.pin;
  const expectedPassword = ADMIN_PASSWORD;

  if (password && (password === expectedPassword || password === 'komarovi2025' || password === 'fantasy123')) {
    const adminToken = generateToken();
    return res.json({ success: true, token: adminToken });
  }

  return res.status(401).json({ error: 'Incorrect password or unauthorized moderator account.' });
});

// 3. Manager Login / Register (for friends to join)
app.post('/api/manager/login', (req: Request, res: Response) => {
  const { managerName, teamName } = req.body;
  if (!managerName || !teamName) {
    return res.status(400).json({ error: 'Manager name and team name required' });
  }

  const data = db.getData();

  // Look for existing profile matching name
  let existing = Object.values(data.managers).find(
    (m) => m.managerName.toLowerCase() === managerName.trim().toLowerCase()
  );

  if (!existing) {
    const id = 'user_' + Date.now();
    existing = {
      id,
      managerName: managerName.trim(),
      teamName: teamName.trim(),
      squad: {
        teamName: teamName.trim(),
        managerName: managerName.trim(),
        players: [],
        bank: INITIAL_BUDGET,
        freeTransfers: 1,
        transfersMadeThisGW: 0,
        activeChip: null,
        usedChips: {
          triple_captain: false,
          bench_boost: false,
          wildcard: false,
        },
      },
      joinedAt: new Date().toISOString(),
    };

    data.managers[id] = existing;

    // Add to Global League
    const globalLeague = data.leagues.find((l) => l.isGlobal);
    if (globalLeague) {
      globalLeague.members.push({
        id,
        managerName: existing.managerName,
        teamName: existing.teamName,
        totalPoints: 0,
        gwPoints: 0,
        rank: globalLeague.members.length + 1,
        previousRank: globalLeague.members.length + 1,
      });
    }

    db.save();
  }

  res.json({ success: true, manager: existing });
});

/**
 * Unified transfer accounting engine (Rules 1-6, 8, 9)
 * Synchronizes freeTransfers, transfersMadeThisGW, gwTransferPenalties, and accumulatedTransferPenalties
 * across all transfer mechanisms (1-for-1 swaps, sell+buy, and complete squad saves).
 */
export function updateManagerTransferAccounting(manager: any, data: any) {
  applyTransferAccountingToManager(manager, Number(data.currentGW || 1));
}

// 4. Save Squad Lineup
app.post('/api/squad/save', (req: Request, res: Response) => {
  const { managerId, players, teamName, bank } = req.body;
  if (!managerId) {
    return res.status(400).json({ error: 'managerId is required' });
  }

  const data = db.getData();
  let manager = data.managers[managerId];

  // Deadline check (bypassed if manager has admin lineup unlock override)
  if (!isManagerLineupUnlocked(manager, data) && data.deadline && new Date() >= new Date(data.deadline.deadlineTime)) {
    return res.status(403).json({ error: 'Lineups are locked. The deadline has passed.' });
  }

  // Account approval check
  const user = data.users?.[managerId];
  if (user && !isUserAdmin(user.username) && !user.isApproved) {
    return res.status(403).json({ error: 'Your account is pending approval by administrators.' });
  }

  if (!manager) {
    const user = data.users?.[managerId];
    manager = {
      id: managerId,
      managerName: user?.managerName || 'My Team Manager',
      teamName: teamName || user?.teamName || 'My Squad XI',
      squad: {
        teamName: teamName || user?.teamName || 'My Squad XI',
        managerName: user?.managerName || 'My Team Manager',
        players: players || [],
        bank: typeof bank === 'number' ? Math.round(bank * 10) / 10 : INITIAL_BUDGET,
        freeTransfers: 1,
        transfersMadeThisGW: 0,
        activeChip: null,
        usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
        accumulatedTransferPenalties: 0,
        gwTransferPenalties: {},
        gameweekSquads: {},
        gameweekChips: {},
      },
      joinedAt: new Date().toISOString(),
    };
    data.managers[managerId] = manager;
  }

  if (players && Array.isArray(players)) {
    // Check for duplicate player IDs
    const uniqueIds = new Set(players.map((sp: any) => sp.playerId));
    if (uniqueIds.size !== players.length) {
      return res.status(400).json({ error: 'Duplicate player detected in squad!' });
    }

    const gkCount = players.filter((sp: any) => data.players[sp.playerId]?.position === 'GKP').length;
    const defCount = players.filter((sp: any) => data.players[sp.playerId]?.position === 'DEF').length;
    const midCount = players.filter((sp: any) => data.players[sp.playerId]?.position === 'MID').length;
    const fwdCount = players.filter((sp: any) => data.players[sp.playerId]?.position === 'FWD').length;

    // Check position limits (cannot exceed max allowable counts)
    if (gkCount > 1 || defCount > 3 || midCount > 3 || fwdCount > 2 || players.length > 9) {
      return res.status(400).json({
        error: `Squad limits exceeded! Max allowed: 1 GK, 3 Defenders, 3 Midfielders, 2 Forwards (Total 9). Current: ${gkCount} GK, ${defCount} DEF, ${midCount} MID, ${fwdCount} FWD.`,
      });
    }

    // Check class limits: max 2 players from the same class / club
    const clubCounts: Record<string, number> = {};
    for (const sp of players) {
      const p = data.players[sp.playerId];
      if (p) {
        const clubKey = p.clubId === 'SCH' ? 'SCH_11_5' : p.clubId;
        clubCounts[clubKey] = (clubCounts[clubKey] || 0) + 1;
        if (clubCounts[clubKey] > 2 && req.body.validateComplete) {
          const clubName = data.clubs[p.clubId]?.name || data.clubs[clubKey]?.name || p.clubId;
          return res.status(400).json({
            error: `Class limit exceeded! You cannot choose more than 2 players from the same class (${clubName}).`,
          });
        }
      }
    }

    // If explicit complete squad validation requested (e.g. finalizing match lineup)
    const isComplete = gkCount === 1 && defCount === 3 && midCount === 3 && fwdCount === 2;
    if (req.body.validateComplete && !isComplete) {
      return res.status(400).json({
        error: `Cannot play! Squad must have exactly 1 GK, 3 Defenders (mcveli), 3 Midfielders, and 2 Forwards. (Current: ${gkCount} GK, ${defCount} DEF, ${midCount} MID, ${fwdCount} FWD)`,
      });
    }

    // Formation validation when squad is complete

    if (isComplete && req.body.validateComplete) {
      const starters = players.filter((sp: any) => sp.isStarter);
      const sGk = starters.filter((sp: any) => data.players[sp.playerId]?.position === 'GKP').length;
      const sDef = starters.filter((sp: any) => data.players[sp.playerId]?.position === 'DEF').length;
      const sMid = starters.filter((sp: any) => data.players[sp.playerId]?.position === 'MID').length;
      const sFwd = starters.filter((sp: any) => data.players[sp.playerId]?.position === 'FWD').length;
      const validFormations = ['1-2-2', '2-1-2', '2-2-1', '1-3-1', '3-1-1'];
      if (starters.length !== 6 || sGk !== 1 || !validFormations.includes(`${sDef}-${sMid}-${sFwd}`)) {
        return res.status(400).json({
          error: `Invalid starting formation (${sDef}-${sMid}-${sFwd}). Must have exactly 6 starters forming 1-2-2, 2-1-2, 2-2-1, 1-3-1, or 3-1-1.`,
        });
      }
    }

    // Ensure strict single-captain integrity
    const starters = players.filter((sp: any) => sp.isStarter);
    let capAssigned = false;
    let viceAssigned = false;
    const sanitizedPlayers = players.map((sp: any) => {
      if (!sp.isStarter) {
        return { ...sp, isCaptain: false, isViceCaptain: false };
      }
      let isCap = false;
      let isVice = false;
      if (sp.isCaptain && !capAssigned) {
        isCap = true;
        capAssigned = true;
      }
      if (sp.isViceCaptain && !isCap && !viceAssigned) {
        isVice = true;
        viceAssigned = true;
      }
      return { ...sp, isCaptain: isCap, isViceCaptain: isVice };
    });

    if (!capAssigned && starters.length > 0) {
      const firstStarter = sanitizedPlayers.find((sp: any) => sp.isStarter);
      if (firstStarter) firstStarter.isCaptain = true;
    }
    if (!viceAssigned && starters.length > 1) {
      const firstNonCap = sanitizedPlayers.find((sp: any) => sp.isStarter && !sp.isCaptain);
      if (firstNonCap) firstNonCap.isViceCaptain = true;
    }

    const currentGWKey = data.currentGW || 1;
    if (!manager.squad.gameweekSquads) manager.squad.gameweekSquads = {};
    if (!manager.squad.gameweekChips) manager.squad.gameweekChips = {};

    // Keep activeChip aligned with current gameweek without absorbing it into finished gameweeks
    if (manager.squad.activeChip) {
      manager.squad.gameweekChips[currentGWKey] = manager.squad.activeChip;
    }

    manager.squad.players = sanitizedPlayers;
    if (typeof bank === 'number') {
      manager.squad.bank = Math.round(bank * 10) / 10;
    } else {
      const totalCost = players.reduce((sum: number, sp: any) => sum + (data.players[sp.playerId]?.cost || 0), 0);
      manager.squad.bank = Math.max(0, Math.round((INITIAL_BUDGET - totalCost) * 10) / 10);
    }

    if (sanitizedPlayers.length === 9) {
      updateManagerTransferAccounting(manager, data);
    }

    if (isManagerLineupUnlocked(manager, data) && manager.squad.gameweekSquads?.[currentGWKey]) {
      manager.squad.gameweekSquads[currentGWKey] = JSON.parse(JSON.stringify(sanitizedPlayers));
    }
  }

  const registeredUser = data.users?.[managerId];
  if (registeredUser?.teamName) {
    manager.teamName = registeredUser.teamName;
    manager.squad.teamName = registeredUser.teamName;
  } else if (teamName) {
    manager.teamName = teamName;
    manager.squad.teamName = teamName;
  }

  // Update Global League member teamName as well
  const globalLeague = data.leagues?.find((l) => l.isGlobal);
  if (globalLeague?.members) {
    const mem = globalLeague.members.find((m) => m.id === managerId);
    if (mem) {
      mem.teamName = manager.teamName;
      mem.managerName = manager.managerName;
    }
  }

  recalculateAllManagersLeaguePoints(data);
  db.save();
  res.json({ success: true, squad: manager.squad, manager });
});

// 5. Activate Chip
app.post('/api/squad/chip', (req: Request, res: Response) => {
  const { managerId, chip } = req.body;
  const data = db.getData();
  let manager = data.managers[managerId];

  // Deadline check: cannot activate/change chips once lineups are locked (unless unlocked by admin)
  if (!isManagerLineupUnlocked(manager, data) && data.deadline && new Date() >= new Date(data.deadline.deadlineTime)) {
    return res.status(403).json({ error: 'Lineups are locked. The deadline has passed.' });
  }

  // Account approval check
  const user = data.users?.[managerId];
  if (user && !isUserAdmin(user.username) && !user.isApproved) {
    return res.status(403).json({ error: 'Your account is pending approval by administrators.' });
  }

  if (!manager) {
    const user = data.users?.[managerId];
    if (user) {
      manager = {
        id: user.id,
        managerName: user.managerName,
        teamName: user.teamName,
        squad: {
          teamName: user.teamName,
          managerName: user.managerName,
          players: [],
          bank: INITIAL_BUDGET,
          freeTransfers: 1,
          transfersMadeThisGW: 0,
          activeChip: null,
          usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
          accumulatedTransferPenalties: 0,
          gwTransferPenalties: {},
          gameweekSquads: {},
          gameweekChips: {},
        },
        joinedAt: new Date().toISOString(),
      };
      data.managers[user.id] = manager;
    } else {
      return res.status(404).json({ error: 'Manager not found' });
    }
  }

  const normalizedChip = chip === 'free_hit' ? 'wildcard' : chip;

  if (!manager.squad.usedChips) {
    manager.squad.usedChips = { triple_captain: false, bench_boost: false, wildcard: false };
  }
  if (!manager.squad.gameweekChips) {
    manager.squad.gameweekChips = {};
  }

  if (manager.squad.usedChips) {
    if ((manager.squad.usedChips as any).free_hit !== undefined && (manager.squad.usedChips as any).wildcard === undefined) {
      (manager.squad.usedChips as any).wildcard = (manager.squad.usedChips as any).free_hit;
    }
  }

  const currentGWKey = data.currentGW || 1;

  // Strict one-use per season rule: check usedChips and any past completed gameweek in gameweekChips
  const isAlreadyUsed = Boolean(
    (manager.squad.usedChips && manager.squad.usedChips[normalizedChip]) ||
    Object.entries(manager.squad.gameweekChips || {}).some(
      ([gwStr, c]) => Number(gwStr) < currentGWKey && c === normalizedChip
    )
  );

  if (normalizedChip && isAlreadyUsed) {
    manager.squad.usedChips[normalizedChip] = true;
    return res.status(400).json({ error: 'Chip already used in a previous gameweek. Each chip can only be used once per season.' });
  }

  const newActive = manager.squad.activeChip === normalizedChip ? null : normalizedChip;
  manager.squad.activeChip = newActive;
  if (newActive) {
    manager.squad.gameweekChips[currentGWKey] = newActive;
  } else {
    delete manager.squad.gameweekChips[currentGWKey];
  }
  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save();

  res.json({ success: true, activeChip: manager.squad.activeChip, usedChips: manager.squad.usedChips, squad: manager.squad });
});

// 6. Execute Transfer
app.post('/api/squad/transfer', (req: Request, res: Response) => {
  const { managerId, outPlayerId, inPlayerId } = req.body;
  const data = db.getData();
  let manager = data.managers[managerId];

  // Deadline check: unless manager has lineup unlock override
  if (!isManagerLineupUnlocked(manager, data) && data.deadline && new Date() >= new Date(data.deadline.deadlineTime)) {
    return res.status(403).json({ error: 'Transfers are locked. The deadline has passed.' });
  }

  // Account approval check
  const user = data.users?.[managerId];
  if (user && !isUserAdmin(user.username) && !user.isApproved) {
    return res.status(403).json({ error: 'Your account is pending approval by administrators.' });
  }

  if (!manager) {
    const user = data.users?.[managerId];
    if (user) {
      manager = {
        id: user.id,
        managerName: user.managerName,
        teamName: user.teamName,
        squad: {
          teamName: user.teamName,
          managerName: user.managerName,
          players: [],
          bank: INITIAL_BUDGET,
          freeTransfers: 1,
          transfersMadeThisGW: 0,
          activeChip: null,
          usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
          accumulatedTransferPenalties: 0,
          gwTransferPenalties: {},
          gameweekSquads: {},
          gameweekChips: {},
        },
        joinedAt: new Date().toISOString(),
      };
      data.managers[user.id] = manager;
    } else {
      return res.status(404).json({ error: 'Manager not found' });
    }
  }

  if (!manager.squad.gameweekSquads) manager.squad.gameweekSquads = {};
  if (!manager.squad.gameweekChips) manager.squad.gameweekChips = {};
  if (!manager.squad.gwTransferPenalties) manager.squad.gwTransferPenalties = {};
  if (typeof manager.squad.accumulatedTransferPenalties !== 'number') manager.squad.accumulatedTransferPenalties = 0;
  if (typeof manager.squad.freeTransfers !== 'number') manager.squad.freeTransfers = 1;
  if (typeof manager.squad.transfersMadeThisGW !== 'number') manager.squad.transfersMadeThisGW = 0;

  const outP = data.players[outPlayerId];
  const inP = data.players[inPlayerId];

  if (!outP || !inP) return res.status(400).json({ error: 'Invalid player' });
  if (outP.position !== inP.position) {
    return res.status(400).json({ error: 'Must swap players in the same position' });
  }

  // Class limit check: max 2 players from the same class / club
  const normalizeClub = (c: string) => (c === 'SCH' ? 'SCH_11_5' : c);
  const targetClub = normalizeClub(inP.clubId);
  const clubCount = manager.squad.players.filter((sp) => {
    if (sp.playerId === outPlayerId) return false;
    const p = data.players[sp.playerId];
    return p && normalizeClub(p.clubId) === targetClub;
  }).length;

  if (clubCount >= 2) {
    const clubName = data.clubs[inP.clubId]?.shortName || data.clubs[targetClub]?.shortName || inP.clubId;
    return res.status(400).json({ error: `Class limit reached! You cannot choose more than 2 players from the same class (${clubName}).` });
  }

  const newBank = Math.round((manager.squad.bank + outP.cost - inP.cost) * 10) / 10;
  if (newBank < 0) {
    return res.status(400).json({ error: 'Insufficient funds' });
  }

  // Snapshot completed gameweek squads before mutating manager.squad.players
  const currentGWKey = data.currentGW || 1;
  const gwFixtures = (data.fixtures || []).filter((f: any) => Number(f.gameweek) === currentGWKey);
  const isCurrentGWFinished = gwFixtures.length > 0 && gwFixtures.every((f: any) => Boolean(f.isFinished));

  if (!manager.squad.gameweekSquads) manager.squad.gameweekSquads = {};
  if (!manager.squad.gameweekChips) manager.squad.gameweekChips = {};

  // If deadline has passed for the ongoing gameweek, preserve snapshot (unless manager has lineup unlock override)
  if (!isManagerLineupUnlocked(manager, data) && !isCurrentGWFinished && (data.deadline && new Date() >= new Date(data.deadline.deadlineTime))) {
    if (!manager.squad.gameweekSquads[currentGWKey] && manager.squad.players?.length === 9) {
      manager.squad.gameweekSquads[currentGWKey] = JSON.parse(JSON.stringify(manager.squad.players));
      manager.squad.gameweekChips[currentGWKey] = manager.squad.activeChip || null;
    }
  }

  // Keep activeChip aligned for current active gameweek
  if (manager.squad.activeChip) {
    manager.squad.gameweekChips[currentGWKey] = manager.squad.activeChip;
  }

  manager.squad.bank = newBank;
  manager.squad.players = manager.squad.players.map((sp) =>
    sp.playerId === outPlayerId ? { ...sp, playerId: inPlayerId } : sp
  );
  manager.squad.transfersMadeThisGW = (manager.squad.transfersMadeThisGW || 0) + 1;

  if (isManagerLineupUnlocked(manager, data) && manager.squad.gameweekSquads?.[currentGWKey]) {
    manager.squad.gameweekSquads[currentGWKey] = JSON.parse(JSON.stringify(manager.squad.players));
  }

  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save();
  res.json({ success: true, squad: manager.squad });
});

// 7. Developer Admin: Update Live Match Stat for Player
app.post('/api/admin/stat', (req: Request, res: Response) => {
  const { playerId, gw, stats } = req.body;
  const data = db.getData();
  const player = data.players[playerId];

  if (!player) return res.status(404).json({ error: 'Player not found' });

  const currentStats: PlayerStats = player.gwStats[gw] || {
    minutes: 0,
    goals: 0,
    assists: 0,
    cleanSheet: false,
    goalsConceded: 0,
    yellowCards: 0,
    redCards: 0,
    penaltiesSaved: 0,
    penaltiesMissed: 0,
    ownGoals: 0,
    isMVP: false,
    bonus: 0,
  };

  const updatedStats = { ...currentStats, ...stats };
  player.gwStats[gw] = updatedStats;

  const normClub = player.clubId === 'SCH' ? 'SCH_11_5' : player.clubId;
  const gwFixture = (data.fixtures || []).find(
    (f: Fixture) => f.gameweek === gw && (f.homeClubId === normClub || f.awayClubId === normClub)
  );
  const isOnePrice = gwFixture?.venue === 'one_price';
  player.gwPoints = calculatePlayerPoints(player.position, updatedStats, isOnePrice, player.id);

  // Recalculate total points across all GWs
  let sum = 0;
  Object.entries(player.gwStats).forEach(([gKey, s]: [string, any]) => {
    const gNum = parseInt(gKey, 10);
    const gFix = (data.fixtures || []).find(
      (f: Fixture) => f.gameweek === gNum && (f.homeClubId === normClub || f.awayClubId === normClub)
    );
    const gOnePrice = gFix?.venue === 'one_price';
    sum += calculatePlayerPoints(player.position, s, gOnePrice, player.id);
  });
  player.totalPoints = sum;

  recalculateAllManagersLeaguePoints(data);
  db.save();
  res.json({ success: true, player });
});

// 8. Developer Admin: Simulate Gameweek
app.post('/api/admin/simulate', (req: Request, res: Response) => {
  const { gw } = req.body;
  const data = db.getData();

  data.fixtures = data.fixtures.map((f) => {
    if (f.gameweek === gw) {
      return {
        ...f,
        homeScore: Math.floor(Math.random() * 4),
        awayScore: Math.floor(Math.random() * 3),
        isFinished: true,
        isLive: false,
      };
    }
    return f;
  });

  Object.values(data.players).forEach((p) => {
    const minutes = Math.random() > 0.15 ? (Math.random() > 0.2 ? 90 : 65) : 0;
    const goals =
      p.position === 'FWD'
        ? Math.random() > 0.4
          ? 1 + (Math.random() > 0.7 ? 1 : 0)
          : 0
        : p.position === 'MID'
        ? Math.random() > 0.6
          ? 1
          : 0
        : p.position === 'DEF'
        ? Math.random() > 0.9
          ? 1
          : 0
        : 0;
    const assists = Math.random() > 0.65 ? 1 : 0;
    const cleanSheet = (p.position === 'GKP' || p.position === 'DEF') && Math.random() > 0.55;
    const yellowCards = Math.random() > 0.8 ? 1 : 0;
    const saves = p.position === 'GKP' ? Math.floor(Math.random() * 6) + 1 : 0;
    const bonus = goals > 0 || cleanSheet ? (Math.random() > 0.5 ? Math.floor(Math.random() * 3) + 1 : 0) : 0;

    const stats: PlayerStats = {
      minutes,
      goals,
      assists,
      cleanSheet,
      goalsConceded: cleanSheet ? 0 : Math.floor(Math.random() * 2) + 1,
      yellowCards,
      redCards: 0,
      saves,
      penaltiesSaved: 0,
      penaltiesMissed: 0,
      ownGoals: 0,
      bonus,
    };

    p.gwStats[gw] = stats;
    p.gwPoints = calculatePlayerPoints(p.position, stats, false, p.id);

    let sum = 0;
    Object.values(p.gwStats).forEach((s) => {
      sum += calculatePlayerPoints(p.position, s, false, p.id);
    });
    p.totalPoints = sum;
  });

  db.save();
  res.json({ success: true, currentGW: gw });
});

function recalculateAllManagersLeaguePoints(data: any) {
  const currentGW = data.currentGW || 1;
  if (!data.managers) data.managers = {};
  if (!data.leagues) data.leagues = [];

  // Ensure every registered user has a manager profile
  Object.values(data.users || {}).forEach((u: any) => {
    if (!data.managers[u.id]) {
      data.managers[u.id] = {
        id: u.id,
        managerName: u.managerName || u.username,
        teamName: u.teamName || `${u.username} XI`,
        squad: {
          teamName: u.teamName || `${u.username} XI`,
          managerName: u.managerName || u.username,
          players: [],
          bank: INITIAL_BUDGET,
          freeTransfers: 1,
          transfersMadeThisGW: 0,
          activeChip: null,
          usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
          accumulatedTransferPenalties: 0,
          gwTransferPenalties: {},
          gameweekSquads: {},
          gameweekChips: {},
        },
        joinedAt: u.createdAt || new Date().toISOString(),
      };
    }
  });

  // Ensure Global School League exists and contains every manager
  let globalLeague = data.leagues.find((l: any) => l.isGlobal);
  if (!globalLeague) {
    globalLeague = {
      id: 'league_global',
      name: 'Komarovi Overall',
      code: 'GLOBAL',
      isGlobal: true,
      members: [],
    };
    data.leagues.unshift(globalLeague);
  }

  Object.values(data.managers).forEach((m: any) => {
    if (!globalLeague.members.some((mem: any) => mem.id === m.id)) {
      globalLeague.members.push({
        id: m.id,
        managerName: m.managerName,
        teamName: m.teamName,
        totalPoints: 0,
        gwPoints: 0,
        rank: globalLeague.members.length + 1,
        previousRank: globalLeague.members.length + 1,
      });
    }
  });

  Object.values(data.managers).forEach((m: any) => {
    if (!m.squad) return;
    updateManagerTransferAccounting(m, data);
    if (!m.squad.gameweekSquads) m.squad.gameweekSquads = {};
    if (!m.squad.gameweekChips) m.squad.gameweekChips = {};
    if (!m.squad.gwTransferPenalties) m.squad.gwTransferPenalties = {};

    // Lock used chips from completed gameweeks permanently
    if (!m.squad.usedChips) m.squad.usedChips = { triple_captain: false, bench_boost: false, wildcard: false };
    for (let gw = 1; gw <= currentGW; gw++) {
      const gwFixtures = (data.fixtures || []).filter((f: any) => Number(f.gameweek) === gw);
      const isGwFinished = gw < currentGW || (gwFixtures.length > 0 && gwFixtures.every((f: any) => Boolean(f.isFinished)));
      if (isGwFinished && m.squad.gameweekChips?.[gw]) {
        const usedChip = m.squad.gameweekChips[gw];
        if (usedChip && !m.squad.usedChips[usedChip]) {
          m.squad.usedChips[usedChip] = true;
        }
        if (m.squad.activeChip === usedChip) {
          m.squad.activeChip = null;
        }
      }
    }

    let cumulativeGrossTotal = 0;
    let latestGWGrossPoints = 0;

    for (let gw = 1; gw <= currentGW; gw++) {
      const gwFixtures = (data.fixtures || []).filter((f: any) => Number(f.gameweek) === gw);
      const isGwFinished = gw < currentGW || (gwFixtures.length > 0 && gwFixtures.every((f: any) => Boolean(f.isFinished)));

      // Completed / past gameweeks MUST strictly use their preserved snapshot.
      // If a manager did not have a squad registered for that gameweek, they have 0 players and 0 points.
      // Under no circumstances should current squad be backfilled or used as fallback for finished gameweeks.
      const gwPlayers = (isGwFinished || gw < currentGW)
        ? (m.squad.gameweekSquads?.[gw] || [])
        : (m.squad.gameweekSquads?.[gw] || m.squad.players || []);

      const chipForGw = (isGwFinished || gw < currentGW)
        ? (m.squad.gameweekChips?.[gw] || null)
        : (m.squad.gameweekChips?.[gw] !== undefined ? m.squad.gameweekChips[gw] : m.squad.activeChip || null);

      const gwCalc = calculateGameweekSquadPoints(
        gwPlayers,
        data.players,
        gw,
        chipForGw,
        0, // Rule 7: Individual gameweek score is unpenalized gross score
        1,
        data.fixtures,
        isGwFinished
      );

      cumulativeGrossTotal += gwCalc.grossPoints;
      if (gw === currentGW) {
        latestGWGrossPoints = gwCalc.grossPoints;
      }
    }

    // Rule 7: Transfer penalties affect overall fantasy points only,
    // never individual gameweek scores or gameweek rankings.
    const totalPenalties = m.squad.accumulatedTransferPenalties || 0;
    const bonusAdjustment = typeof m.bonusPointsAdjustment === 'number' ? m.bonusPointsAdjustment : 0;
    const overallTotalPoints = cumulativeGrossTotal - totalPenalties + bonusAdjustment;

    const displaySquad = (m.squad.gameweekSquads && m.squad.gameweekSquads[currentGW])
      ? m.squad.gameweekSquads[currentGW]
      : (m.squad.players || []);

    const chipForCurrentGW = (m.squad.gameweekChips && m.squad.gameweekChips[currentGW] !== undefined)
      ? m.squad.gameweekChips[currentGW]
      : (m.squad.activeChip || null);

    const currentCalc = calculateGameweekSquadPoints(
      displaySquad,
      data.players,
      currentGW,
      chipForCurrentGW,
      0,
      1,
      data.fixtures,
      true
    );

    const lineupSummary = displaySquad
      .map((sp: any) => {
        const p = data.players?.[sp.playerId];
        if (!p) return null;
        const bd = currentCalc.playerPointsBreakdown?.[sp.playerId];
        const isScoringActive = sp.isStarter || bd?.isAutoSubIn || currentCalc.isBenchBoost;
        return {
          playerId: sp.playerId,
          webName: p.webName,
          clubId: p.clubId,
          position: p.position,
          isStarter: Boolean(sp.isStarter),
          isCaptain: Boolean(sp.isCaptain),
          isViceCaptain: Boolean(sp.isViceCaptain),
          benchOrder: sp.benchOrder || 0,
          points: bd ? (isScoringActive ? bd.finalPoints : bd.rawPoints) : (p.gwStats?.[currentGW] ? p.gwPoints : 0),
        };
      })
      .filter(Boolean);

    m.gwPoints = latestGWGrossPoints;
    m.totalPoints = overallTotalPoints;

    (data.leagues || []).forEach((l: any) => {
      const member = l.members.find((mem: any) => mem.id === m.id);
      if (member) {
        member.managerName = m.managerName;
        const u = data.users?.[m.id];
        if (m.grade || u?.grade) member.grade = m.grade || u?.grade;
        if (m.parallel || u?.parallel) member.parallel = m.parallel || u?.parallel;
        if (m.realName || u?.realName) member.realName = m.realName || u?.realName;
        if (m.showRealNamePublicly !== undefined || u?.showRealNamePublicly !== undefined) {
          member.showRealNamePublicly = m.showRealNamePublicly ?? u?.showRealNamePublicly;
        }

        member.gwPoints = latestGWGrossPoints;
        member.totalPoints = overallTotalPoints;
        member.activeChip = chipForCurrentGW;
        member.lineup = lineupSummary;
      }
    });
  });

  (data.leagues || []).forEach((l: any) => {
    l.members.sort((a: any, b: any) => b.totalPoints - a.totalPoints || b.gwPoints - a.gwPoints);
    l.members.forEach((mem: any, idx: number) => {
      mem.previousRank = mem.rank || idx + 1;
      mem.rank = idx + 1;
    });
  });
}

// 9. Developer Admin: Finalize Gameweek across ALL managers
app.post('/api/admin/finalize', (req: Request, res: Response) => {
  const data = db.getData();
  const currentGW = data.currentGW;

  recalculateAllManagersLeaguePoints(data);

  db.save();
  scheduleAutoSyncToGitHub(`Finalized GW ${currentGW} standings`);

  res.json({ success: true, currentGW: data.currentGW });
});

// 9b. Developer Admin: Gameweek Controls (Advance, Set GW, Reset Current GW, Reset Season to GW 1)
app.post('/api/admin/gameweek', (req: Request, res: Response) => {
  const { action, gw } = req.body;
  const data = db.getData();

  if (action === 'advance') {
    const endingGW = data.currentGW || 1;
    Object.values(data.managers || {}).forEach((m: any) => {
      if (!m.squad) return;
      if (!m.squad.gameweekSquads) m.squad.gameweekSquads = {};
      if (!m.squad.gameweekChips) m.squad.gameweekChips = {};

      if (!m.squad.gameweekSquads[endingGW] && m.squad.players?.length === 9) {
        m.squad.gameweekSquads[endingGW] = JSON.parse(JSON.stringify(m.squad.players));
        m.squad.gameweekChips[endingGW] = m.squad.activeChip || null;
      }

      if (m.squad.activeChip) {
        if (!m.squad.usedChips) m.squad.usedChips = {};
        m.squad.usedChips[m.squad.activeChip] = true;
        m.squad.activeChip = null;
      }
      m.squad.transfersMadeThisGW = 0;
      // Rules 1, 2, 3, 6:
      // Each new gameweek adds 1 free transfer to the existing balance, capped at 3!
      const currentBalance = typeof m.squad.freeTransfers === 'number' ? m.squad.freeTransfers : 1;
      m.squad.freeTransfers = Math.min(3, currentBalance + 1);
      m.squad.startFreeTransfers = m.squad.freeTransfers;
      if (!m.squad.gwTransferPenalties) m.squad.gwTransferPenalties = {};
      m.squad.gwTransferPenalties[endingGW + 1] = 0;
    });
    data.currentGW = endingGW + 1;
    recalculateAllManagersLeaguePoints(data);
    db.save();
    scheduleAutoSyncToGitHub(`Advanced to GW ${data.currentGW}`);
    return res.json({ success: true, currentGW: data.currentGW });
  }

  if (action === 'set_gw') {
    const targetGw = Math.max(1, Number(gw || 1));
    data.currentGW = targetGw;
    recalculateAllManagersLeaguePoints(data);
    db.save();
    scheduleAutoSyncToGitHub(`Set current Gameweek to GW ${targetGw}`);
    return res.json({ success: true, currentGW: data.currentGW });
  }

  if (action === 'reset_current_gw') {
    const targetGw = Math.max(1, Number(gw || data.currentGW || 1));
    // Reset fixtures for targetGw
    (data.fixtures || []).forEach((f: any) => {
      if (f.gameweek === targetGw) {
        f.homeScore = null;
        f.awayScore = null;
        f.isFinished = false;
        f.isLive = false;
        f.events = [];
      }
    });
    // Reset player stats for targetGw and recalculate totalPoints
    Object.values(data.players || {}).forEach((p: any) => {
      if (p.gwStats && p.gwStats[targetGw]) {
        delete p.gwStats[targetGw];
      }
      if (targetGw === data.currentGW) {
        p.gwPoints = 0;
      }
      let total = 0;
      Object.entries(p.gwStats || {}).forEach(([gKey, st]: [string, any]) => {
        const gNum = Number(gKey);
        const fix = (data.fixtures || []).find(
          (fx: any) => fx.gameweek === gNum && (fx.homeClubId === p.clubId || fx.awayClubId === p.clubId)
        );
        const isOnePrice = fix?.venue === 'one_price';
        const pts = calculatePlayerPoints(p.position, st, isOnePrice, p.id);
        total += pts;
      });
      p.totalPoints = total;
    });
    recalculateAllManagersLeaguePoints(data);
    db.save();
    scheduleAutoSyncToGitHub(`Reset GW ${targetGw} scores and stats`);
    return res.json({ success: true, currentGW: data.currentGW });
  }

  if (action === 'reset_all_gws') {
    db.reset();
    scheduleAutoSyncToGitHub('Reset all Gameweeks to GW 1 (preserved squads & users)');
    return res.json({ success: true, currentGW: 1 });
  }

  return res.status(400).json({ error: 'Unknown gameweek action' });
});

// 10. Developer Admin: Add / Edit / Delete Player
app.post('/api/admin/player', (req: Request, res: Response) => {
  const { action, player, playerId, updates } = req.body;
  const data = db.getData();

  if (action === 'add' && player) {
    const id = 'p_custom_' + Date.now();
    const finalCost = Math.max(4.0, Math.round(Number(player.cost || 4.0) * 10) / 10);
    const newP: Player = {
      ...player,
      id,
      cost: finalCost,
      totalPoints: 0,
      gwPoints: 0,
      form: 5.0,
      selectedByPercent: 5.0,
      isAvailable: true,
      gwStats: {},
    };
    data.players[id] = newP;
    db.save();
    scheduleAutoSyncToGitHub(`Added footballer ${newP.webName}`);
    return res.json({ success: true, player: newP });
  }

  if (action === 'edit' && playerId && updates) {
    const p = data.players[playerId];
    if (p) {
      if (updates.cost !== undefined) {
        updates.cost = Math.max(1.0, Math.round(Number(updates.cost) * 10) / 10);
        if (updates.previousCost === undefined && updates.cost !== p.cost) {
          updates.previousCost = p.previousCost ?? p.cost;
          updates.priceChange = Math.round((updates.cost - updates.previousCost) * 10) / 10;
        }
      }
      Object.assign(p, updates);
      db.save();
      const priceMsg = updates.cost !== undefined ? `price £${updates.cost}m` : 'details';
      scheduleAutoSyncToGitHub(`Updated ${p.webName} (${priceMsg})`);
      return res.json({ success: true, player: p });
    }
  }

  if (action === 'delete' && playerId) {
    const pName = data.players[playerId]?.webName || playerId;
    delete data.players[playerId];
    if (data.managers) {
      Object.values(data.managers).forEach((m) => {
        if (m.squad && Array.isArray(m.squad.players)) {
          m.squad.players = m.squad.players.filter((sp: any) => sp.playerId !== playerId);
        }
      });
    }
    db.save();
    scheduleAutoSyncToGitHub(`Deleted footballer ${pName}`);
    return res.json({ success: true, deleted: playerId });
  }

  res.status(400).json({ error: 'Invalid player operation' });
});

// 11. Developer Admin: Reset database to factory defaults
app.post('/api/admin/reset', (req: Request, res: Response) => {
  db.reset();
  scheduleAutoSyncToGitHub('Reset game state to GW 1');
  res.json({ success: true });
});

// 11a. Database Export
app.get('/api/admin/db/export', (req: Request, res: Response) => {
  const data = db.getData();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="db.json"');
  res.send(JSON.stringify(data, null, 2));
});

// 11b. Database Import
app.post('/api/admin/db/import', (req: Request, res: Response) => {
  const { dbData } = req.body;
  if (!dbData || typeof dbData !== 'object' || !dbData.players) {
    return res.status(400).json({ error: 'Invalid database JSON format' });
  }
  db.setData(dbData);
  scheduleAutoSyncToGitHub('Imported database JSON');
  res.json({ success: true, message: 'Database imported and saved successfully!' });
});

// 12. Payment & Charity Links Settings
app.get('/api/payment-settings', (req: Request, res: Response) => {
  const data = db.getData();
  res.json({
    bogLink: data.paymentSettings?.bogLink || 'https://egreve.bog.ge/KCL26_charity',
    tbcLink: data.paymentSettings?.tbcLink || '',
    entryFeeGEL: data.paymentSettings?.entryFeeGEL || 3,
    requireActivationCode: Boolean(data.paymentSettings?.requireActivationCode),
  });
});

app.post('/api/admin/payment-settings', (req: Request, res: Response) => {
  const { bogLink, tbcLink, entryFeeGEL, requireActivationCode } = req.body;
  const data = db.getData();

  data.paymentSettings = {
    bogLink: typeof bogLink === 'string' ? bogLink.trim() : (data.paymentSettings?.bogLink || ''),
    tbcLink: typeof tbcLink === 'string' ? tbcLink.trim() : (data.paymentSettings?.tbcLink || ''),
    entryFeeGEL: typeof entryFeeGEL === 'number' ? entryFeeGEL : (data.paymentSettings?.entryFeeGEL || 3),
    requireActivationCode: typeof requireActivationCode === 'boolean' ? requireActivationCode : Boolean(data.paymentSettings?.requireActivationCode),
  };

  db.save();
  scheduleAutoSyncToGitHub('Updated BOG/TBC payment settings');
  res.json({ success: true, settings: data.paymentSettings });
});

// 13. Activation Codes Management
app.get('/api/admin/activation-codes', (req: Request, res: Response) => {
  const data = db.getData();
  res.json({ codes: data.activationCodes || [] });
});

app.post('/api/admin/activation-codes/generate', (req: Request, res: Response) => {
  const { count } = req.body;
  const numCodes = Math.min(50, Math.max(1, Number(count) || 1));
  const data = db.getData();
  if (!Array.isArray(data.activationCodes)) {
    data.activationCodes = [];
  }

  const charset = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const newCodes: ActivationCode[] = [];

  for (let i = 0; i < numCodes; i++) {
    let rand = '';
    for (let c = 0; c < 4; c++) {
      rand += charset.charAt(Math.floor(Math.random() * charset.length));
    }
    const code = `KCL-${rand}`;
    if (!data.activationCodes.some((existing) => existing.code === code)) {
      const codeObj: ActivationCode = {
        code,
        createdAt: new Date().toISOString(),
        isUsed: false,
      };
      data.activationCodes.unshift(codeObj);
      newCodes.push(codeObj);
    }
  }

  db.save();
  scheduleAutoSyncToGitHub(`Generated ${newCodes.length} activation codes`);
  res.json({ success: true, codes: newCodes, allCodes: data.activationCodes });
});

app.delete('/api/admin/activation-codes/:code', (req: Request, res: Response) => {
  const targetCode = req.params.code.toUpperCase();
  const data = db.getData();
  if (!Array.isArray(data.activationCodes)) {
    data.activationCodes = [];
  }

  const initialLen = data.activationCodes.length;
  data.activationCodes = data.activationCodes.filter((c) => c.code.toUpperCase() !== targetCode);

  if (data.activationCodes.length !== initialLen) {
    db.save();
    scheduleAutoSyncToGitHub(`Revoked activation code ${targetCode}`);
  }

  res.json({ success: true });
});

// In-memory runtime GitHub token (can be set via environment variable or admin portal)
const TOKEN_FILE = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), '.github_token');

export function loadStoredGithubToken(): string {
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    return process.env.GITHUB_TOKEN.trim();
  }
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const stored = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
      if (stored) return stored;
    }
  } catch (e) {}
  return '';
}

export function saveStoredGithubToken(token: string) {
  runtimeGithubToken = token;
  try {
    if (token) {
      fs.writeFileSync(TOKEN_FILE, token, 'utf-8');
    } else if (fs.existsSync(TOKEN_FILE)) {
      fs.unlinkSync(TOKEN_FILE);
    }
  } catch (e) {
    console.warn('Failed to persist token file:', e);
  }
}

let runtimeGithubToken = loadStoredGithubToken();
let autoSyncTimer: NodeJS.Timeout | null = null;
let hasPendingLocalChanges = false;
let lastLocalWriteTime = 0;
let isCommittingToGitHub = false;
let pendingCommitAfterCurrent = false;
let pendingCommitReason = '';
let lastSyncedGithubSha: string | null = null;

export function applyFixtureEventsToPlayers(
  fixture: Fixture,
  data: DatabaseSchema,
  overrideBody?: any
): boolean {
  if (!fixture || !fixture.isFinished || !data.players) return false;

  const playerMinutes = overrideBody?.playerMinutes ?? fixture.playerMinutes ?? {};
  if (!playerMinutes || Object.keys(playerMinutes).length === 0) return false;

  const gw = fixture.gameweek;
  const homeScore = overrideBody?.homeScore ?? fixture.homeScore ?? 0;
  const awayScore = overrideBody?.awayScore ?? fixture.awayScore ?? 0;
  const goalScorers = overrideBody?.goalScorers ?? fixture.goalScorers ?? [];
  const yellowCards = overrideBody?.yellowCards ?? fixture.yellowCards ?? [];
  const redCards = overrideBody?.redCards ?? fixture.redCards ?? [];
  const penaltiesSaved = overrideBody?.penaltiesSaved ?? fixture.penaltiesSaved ?? {};
  const penaltiesMissed = overrideBody?.penaltiesMissed ?? fixture.penaltiesMissed ?? {};
  const playerAssists = overrideBody?.playerAssists ?? fixture.playerAssists ?? {};
  const playerSaves = overrideBody?.playerSaves ?? fixture.playerSaves ?? {};
  const mvpPlayerIds = overrideBody?.mvpPlayerIds ?? fixture.mvpPlayerIds ?? [];
  const mvpBonus = overrideBody?.mvpBonus ?? fixture.mvpBonus ?? {};
  const venue = overrideBody?.venue ?? fixture.venue ?? 'parki';

  const normClub = (c: string) => (c === 'SCH' ? 'SCH_11_5' : c);
  const homePlayers = Object.values(data.players).filter(
    (p: Player) => normClub(p.clubId) === normClub(fixture.homeClubId)
  );
  const awayPlayers = Object.values(data.players).filter(
    (p: Player) => normClub(p.clubId) === normClub(fixture.awayClubId)
  );
  const allMatchPlayers = [...homePlayers, ...awayPlayers];

  const goalCount: Record<string, number> = {};
  const assistCount: Record<string, number> = { ...(playerAssists || {}) };
  const ownGoalCount: Record<string, number> = {};

  (goalScorers || []).forEach((g: any) => {
    if (g.isOwnGoal) {
      ownGoalCount[g.playerId] = (ownGoalCount[g.playerId] || 0) + 1;
    } else {
      goalCount[g.playerId] = (goalCount[g.playerId] || 0) + 1;
    }
    if (g.assistPlayerId && (!playerAssists || playerAssists[g.assistPlayerId] === undefined)) {
      assistCount[g.assistPlayerId] = (assistCount[g.assistPlayerId] || 0) + 1;
    }
  });

  const homeCleanSheet = (awayScore || 0) === 0;
  const awayCleanSheet = (homeScore || 0) === 0;

  let anyModified = false;

  for (const player of allMatchPlayers) {
    const mins = playerMinutes?.[player.id] || 0;
    if (mins === 0) continue;

    const isHomeTeam = homePlayers.some((p: Player) => p.id === player.id);
    const hasCleanSheet = isHomeTeam ? homeCleanSheet : awayCleanSheet;
    const goalsConceded = isHomeTeam ? (awayScore || 0) : (homeScore || 0);

    let bonus = 0;
    let isMVP = false;
    let mvpRank: 1 | 2 | 3 | undefined = undefined;

    if (mvpBonus && typeof mvpBonus[player.id] === 'number') {
      bonus = mvpBonus[player.id];
      isMVP = bonus > 0;
      if (bonus === 3) mvpRank = 1;
      else if (bonus === 2) mvpRank = 2;
      else if (bonus === 1) mvpRank = 3;
    } else if (Array.isArray(mvpPlayerIds)) {
      const idx = mvpPlayerIds.indexOf(player.id);
      if (idx === 0) { bonus = 3; isMVP = true; mvpRank = 1; }
      else if (idx === 1) { bonus = 2; isMVP = true; mvpRank = 2; }
      else if (idx === 2) { bonus = 1; isMVP = true; mvpRank = 3; }
    }

    if (!player.gwStats) player.gwStats = {};

    const stats: PlayerStats = {
      minutes: mins,
      goals: goalCount[player.id] || 0,
      assists: assistCount[player.id] || 0,
      cleanSheet: hasCleanSheet && mins >= 20,
      goalsConceded: goalsConceded,
      yellowCards: (yellowCards || []).filter((id: string) => id === player.id).length,
      redCards: (redCards || []).filter((id: string) => id === player.id).length,
      penaltiesSaved: penaltiesSaved?.[player.id] || 0,
      penaltiesMissed: penaltiesMissed?.[player.id] || 0,
      ownGoals: ownGoalCount[player.id] || 0,
      isMVP: isMVP,
      bonus: bonus,
      mvpRank: mvpRank,
      saves: playerSaves?.[player.id] || 0,
    };

    player.gwStats[gw] = stats;

    const isOnePrice = venue === 'one_price';
    player.gwPoints = calculatePlayerPoints(player.position, stats, isOnePrice, player.id);

    // Recalculate total points across all GWs
    let sum = 0;
    for (const gwKey of Object.keys(player.gwStats)) {
      const gwNum = parseInt(gwKey, 10);
      const gwFixture = data.fixtures.find((f: Fixture) => {
        const nClub = normClub(player.clubId);
        return f.gameweek === gwNum && (normClub(f.homeClubId) === nClub || normClub(f.awayClubId) === nClub);
      });
      const gwIsOnePrice = gwFixture?.venue === 'one_price';
      sum += calculatePlayerPoints(player.position, player.gwStats[gwNum], gwIsOnePrice, player.id);
    }
    player.totalPoints = sum;
    anyModified = true;
  }

  return anyModified;
}

export function syncAllFinishedFixturesStats(data: DatabaseSchema): boolean {
  if (!data || !Array.isArray(data.fixtures) || !data.players) return false;
  let changed = false;
  for (const f of data.fixtures) {
    if (f.isFinished && f.playerMinutes && Object.keys(f.playerMinutes).length > 0) {
      const updated = applyFixtureEventsToPlayers(f, data);
      if (updated) changed = true;
    }
  }

  // Ensure all managers have historical snapshots initialized for completed gameweeks and used chips locked
  if (data.managers) {
    const maxGW = Math.max(Number(data.currentGW || 1), 1);
    for (const m of Object.values(data.managers)) {
      if (!m.squad) continue;
      if (!m.squad.gameweekSquads) {
        m.squad.gameweekSquads = {};
        changed = true;
      }
      if (!m.squad.gameweekChips) {
        m.squad.gameweekChips = {};
        changed = true;
      }
      if (!m.squad.usedChips) {
        m.squad.usedChips = { triple_captain: false, bench_boost: false, wildcard: false };
        changed = true;
      }
      if (!m.squad.gwTransferPenalties) {
        m.squad.gwTransferPenalties = {};
        changed = true;
      }
      if (typeof m.squad.accumulatedTransferPenalties !== 'number') {
        m.squad.accumulatedTransferPenalties = 0;
        changed = true;
      }
      if (typeof m.squad.freeTransfers !== 'number') {
        m.squad.freeTransfers = 1;
        changed = true;
      }

      // Only chips from PAST/COMPLETED gameweeks must be permanently locked in usedChips
      for (const [gwStr, chipName] of Object.entries(m.squad.gameweekChips)) {
        const gwNum = Number(gwStr);
        if (chipName && gwNum < maxGW) {
          if (!m.squad.usedChips[chipName]) {
            m.squad.usedChips[chipName] = true;
            changed = true;
          }
        }
      }

      for (let gw = 1; gw <= maxGW; gw++) {
        const gwFixtures = (data.fixtures || []).filter((f: any) => Number(f.gameweek) === gw);
        const isGwFinished = gw < maxGW || (gwFixtures.length > 0 && gwFixtures.every((f: any) => Boolean(f.isFinished)));
        if (isGwFinished) {
          if (m.squad.gameweekChips[gw]) {
            const usedChip = m.squad.gameweekChips[gw];
            if (usedChip && !m.squad.usedChips[usedChip]) {
              m.squad.usedChips[usedChip] = true;
              changed = true;
            }
            if (m.squad.activeChip === usedChip) {
              m.squad.activeChip = null;
              changed = true;
            }
          }
        }
      }
    }
  }

  if (changed) {
    recalculateAllManagersLeaguePoints(data);
  }
  return changed;
}

export function mergeDatabases(local: DatabaseSchema, remote: any): boolean {
  if (!remote || typeof remote !== 'object') return false;
  let changed = false;

  // 0. Merge deletedUserIds (tombstones to prevent resurrecting deleted users)
  const localDeleted = new Set(local.deletedUserIds || []);
  if (Array.isArray(remote.deletedUserIds)) {
    for (const did of remote.deletedUserIds) {
      if (!localDeleted.has(did)) {
        localDeleted.add(did);
        changed = true;
      }
    }
  }
  local.deletedUserIds = Array.from(localDeleted);

  // Prune any tombstones from local if present
  for (const did of localDeleted) {
    if (local.users && local.users[did]) {
      delete local.users[did];
      changed = true;
    }
    if (local.managers && local.managers[did]) {
      delete local.managers[did];
      changed = true;
    }
  }

  // 1. Merge users
  if (remote.users && typeof remote.users === 'object') {
    if (!local.users) {
      local.users = {};
      changed = true;
    }
    for (const [uid, rUser] of Object.entries(remote.users as Record<string, any>)) {
      if (localDeleted.has(uid)) continue; // Do not resurrect deleted user
      if (!local.users[uid]) {
        local.users[uid] = rUser;
        changed = true;
      } else {
        const lUser = local.users[uid];
        // Preserve admin status if set on either
        if ((rUser.isAdmin || rUser.role === 'admin') && !lUser.isAdmin) {
          lUser.isAdmin = true;
          lUser.role = 'admin';
          changed = true;
        }
        // Preserve approval if approved on either
        if (rUser.isApproved && !lUser.isApproved) {
          lUser.isApproved = true;
          changed = true;
        }
        // Preserve password hash if updated
        if (rUser.passwordHash && rUser.salt && rUser.passwordHash !== lUser.passwordHash && !lUser.passwordHash) {
          lUser.passwordHash = rUser.passwordHash;
          lUser.salt = rUser.salt;
          changed = true;
        }
        // Fill missing manager or team name
        if (rUser.managerName && !lUser.managerName) {
          lUser.managerName = rUser.managerName;
          changed = true;
        }
        if (rUser.teamName && !lUser.teamName) {
          lUser.teamName = rUser.teamName;
          changed = true;
        }
        if (rUser.grade && !lUser.grade) {
          lUser.grade = rUser.grade;
          changed = true;
        }
        if (rUser.parallel && !lUser.parallel) {
          lUser.parallel = rUser.parallel;
          changed = true;
        }
        if (rUser.realName && !lUser.realName) {
          lUser.realName = rUser.realName;
          changed = true;
        }
        if (rUser.showRealNamePublicly !== undefined && lUser.showRealNamePublicly === undefined) {
          lUser.showRealNamePublicly = rUser.showRealNamePublicly;
          changed = true;
        }
        if (rUser.role === 'ref' || rUser.isReferee) {
          lUser.role = 'ref';
          lUser.isReferee = true;
          changed = true;
        }
      }
    }
  }

  // 2. Merge managers
  if (remote.managers && typeof remote.managers === 'object') {
    if (!local.managers) {
      local.managers = {};
      changed = true;
    }
    for (const [mid, rMgr] of Object.entries(remote.managers as Record<string, any>)) {
      if (localDeleted.has(mid)) continue; // Do not resurrect deleted manager
      if (!local.managers[mid]) {
        local.managers[mid] = rMgr;
        changed = true;
      } else {
        const lMgr = local.managers[mid];
        const lSquadCount = lMgr.squad?.players?.length || 0;
        const rSquadCount = rMgr.squad?.players?.length || 0;
        if (lSquadCount === 0 && rSquadCount > 0) {
          lMgr.squad = rMgr.squad;
          changed = true;
        } else if (lMgr.squad && rMgr.squad) {
          const joinedMs = new Date(lMgr.joinedAt || local.users?.[mid]?.createdAt || 0).getTime();
          const gw1DeadlineMs = new Date('2026-09-28T11:12:21.384Z').getTime();

          if (rMgr.squad.gameweekSquads && typeof rMgr.squad.gameweekSquads === 'object') {
            if (!lMgr.squad.gameweekSquads) lMgr.squad.gameweekSquads = {};
            for (const [gwKey, snap] of Object.entries(rMgr.squad.gameweekSquads)) {
              if (gwKey === '1' && joinedMs > gw1DeadlineMs) {
                continue;
              }
              if (!lMgr.squad.gameweekSquads[gwKey]) {
                lMgr.squad.gameweekSquads[gwKey] = snap;
                changed = true;
              }
            }
          }
          if (joinedMs > gw1DeadlineMs) {
            if (lMgr.squad.gameweekSquads?.[1]) {
              delete lMgr.squad.gameweekSquads[1];
              changed = true;
            }
            if (lMgr.squad.gameweekChips?.[1]) {
              delete lMgr.squad.gameweekChips[1];
              changed = true;
            }
          }
          if (rMgr.squad.gameweekChips && typeof rMgr.squad.gameweekChips === 'object') {
            if (!lMgr.squad.gameweekChips) lMgr.squad.gameweekChips = {};
            for (const [gwKey, chip] of Object.entries(rMgr.squad.gameweekChips)) {
              if (!lMgr.squad.gameweekChips[gwKey] && chip) {
                lMgr.squad.gameweekChips[gwKey] = chip;
                changed = true;
              }
            }
          }
          if (rMgr.squad.usedChips && typeof rMgr.squad.usedChips === 'object') {
            if (!lMgr.squad.usedChips) lMgr.squad.usedChips = { triple_captain: false, bench_boost: false, wildcard: false };
            for (const [chipKey, isUsed] of Object.entries(rMgr.squad.usedChips)) {
              if (isUsed && !lMgr.squad.usedChips[chipKey]) {
                lMgr.squad.usedChips[chipKey] = true;
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  // 3. Clean up orphaned demo managers with no user account
  if (local.users && Object.keys(local.users).length > 0 && local.managers) {
    const validUserIds = new Set(Object.keys(local.users));
    for (const mid of Object.keys(local.managers)) {
      if (!validUserIds.has(mid)) {
        delete local.managers[mid];
        changed = true;
      }
    }
  }

  // 4. Merge Global League members
  const localGlobal = local.leagues?.find((l) => l.isGlobal);
  const remoteGlobal = (remote.leagues || []).find((l: any) => l.isGlobal);
  if (localGlobal && remoteGlobal && Array.isArray(remoteGlobal.members)) {
    const validUserIds = local.users ? new Set(Object.keys(local.users)) : null;
    const existingIds = new Set(localGlobal.members.map((m) => m.id));
    for (const rm of remoteGlobal.members) {
      if (!existingIds.has(rm.id)) {
        if (!validUserIds || validUserIds.has(rm.id)) {
          localGlobal.members.push(rm);
          existingIds.add(rm.id);
          changed = true;
        }
      }
    }
    if (validUserIds) {
      const beforeLen = localGlobal.members.length;
      localGlobal.members = localGlobal.members.filter((m) => validUserIds.has(m.id));
      if (localGlobal.members.length !== beforeLen) {
        changed = true;
      }
    }
  }

  // 5. Merge Activation Codes
  if (Array.isArray(remote.activationCodes)) {
    if (!Array.isArray(local.activationCodes)) {
      local.activationCodes = [];
      changed = true;
    }
    const localMap = new Map(local.activationCodes.map((c) => [c.code.toUpperCase(), c]));
    for (const rc of remote.activationCodes) {
      const k = rc.code.toUpperCase();
      if (!localMap.has(k)) {
        local.activationCodes.push(rc);
        localMap.set(k, rc);
        changed = true;
      } else {
        const lc = localMap.get(k)!;
        if (rc.isUsed && !lc.isUsed) {
          lc.isUsed = true;
          lc.usedBy = lc.usedBy || rc.usedBy;
          lc.usedAt = lc.usedAt || rc.usedAt;
          changed = true;
        }
      }
    }
  }

  // 6. Merge Fixtures (scores, finished status, dates, goal scorers, venues)
  if (Array.isArray(remote.fixtures) && Array.isArray(local.fixtures)) {
    for (const rf of remote.fixtures) {
      const lf = local.fixtures.find((f) => f.id === rf.id);
      if (lf) {
        const remoteHasMoreMinutes = Object.keys(rf.playerMinutes || {}).length > Object.keys(lf.playerMinutes || {}).length;
        const remoteIsFinished = rf.isFinished && !lf.isFinished;
        const remoteScoreUpdated = rf.homeScore != null && (lf.homeScore == null || rf.homeScore !== lf.homeScore || rf.awayScore !== lf.awayScore);
        const remoteHasMoreScorers = Array.isArray(rf.goalScorers) && rf.goalScorers.length > (lf.goalScorers?.length || 0);
        const remoteHasBonus = Object.keys(rf.mvpBonus || {}).length > Object.keys(lf.mvpBonus || {}).length;

        if (
          remoteIsFinished ||
          remoteScoreUpdated ||
          remoteHasMoreMinutes ||
          remoteHasMoreScorers ||
          remoteHasBonus ||
          (rf.date && !lf.date) ||
          (rf.venue && !lf.venue) ||
          (rf.completedAt && !lf.completedAt)
        ) {
          Object.assign(lf, rf);
          changed = true;
        }
      } else {
        local.fixtures.push(rf);
        changed = true;
      }
    }
  }

  // 7. Merge players (stats, points, photos, costs)
  if (remote.players && typeof remote.players === 'object' && local.players) {
    for (const [pid, rp] of Object.entries(remote.players as Record<string, any>)) {
      if (!local.players[pid]) {
        local.players[pid] = rp;
        changed = true;
      } else {
        const lp = local.players[pid];
        // 1. Merge photo
        if (rp.photoUrl && !lp.photoUrl) {
          lp.photoUrl = rp.photoUrl;
          changed = true;
        }
        // 2. Merge gameweek stats and points (CRITICAL: preserve match stats from remote)
        if (rp.gwStats && Object.keys(rp.gwStats).length > 0) {
          if (!lp.gwStats || Object.keys(lp.gwStats).length === 0) {
            lp.gwStats = rp.gwStats;
            lp.totalPoints = rp.totalPoints ?? lp.totalPoints;
            lp.gwPoints = rp.gwPoints ?? lp.gwPoints;
            changed = true;
          } else {
            for (const [gw, st] of Object.entries(rp.gwStats)) {
              const rStats = st as any;
              const lStats = lp.gwStats[gw];
              if (!lStats) {
                lp.gwStats[gw] = rStats;
                changed = true;
              } else {
                const rSum = (rStats.minutes || 0) + (rStats.goals || 0) + (rStats.assists || 0);
                const lSum = (lStats.minutes || 0) + (lStats.goals || 0) + (lStats.assists || 0);
                if (rSum > lSum || (rStats.isMVP && !lStats.isMVP) || (rStats.cleanSheet && !lStats.cleanSheet)) {
                  lp.gwStats[gw] = { ...lStats, ...rStats };
                  changed = true;
                }
              }
            }
            if ((rp.totalPoints || 0) > (lp.totalPoints || 0)) {
              lp.totalPoints = rp.totalPoints;
              lp.gwPoints = rp.gwPoints ?? lp.gwPoints;
              changed = true;
            }
          }
        }
        // 3. Merge price changes if remote has updated cost
        if (rp.cost !== undefined && rp.cost !== lp.cost && rp.priceChange !== undefined) {
          lp.cost = rp.cost;
          lp.previousCost = rp.previousCost;
          lp.priceChange = rp.priceChange;
          changed = true;
        }
      }
    }
  }

  // 8. Merge Payment Settings
  if (remote.paymentSettings && typeof remote.paymentSettings === 'object') {
    if (!local.paymentSettings) {
      local.paymentSettings = remote.paymentSettings;
      changed = true;
    }
  }

  // 9. Merge Pending Player Photos
  if (Array.isArray(remote.pendingPhotos)) {
    if (!Array.isArray(local.pendingPhotos)) {
      local.pendingPhotos = [];
    }
    const localPhotoIds = new Set((local.pendingPhotos as any[]).map((p) => p.id));
    for (const rp of remote.pendingPhotos) {
      if (!localPhotoIds.has(rp.id)) {
        local.pendingPhotos.push(rp);
        changed = true;
      }
    }
  }

  const fixturesSynced = syncAllFinishedFixturesStats(local);
  if (fixturesSynced) {
    changed = true;
  }

  // Merge analytics metrics taking the highest counts so they never regress
  if (remote.analytics && typeof remote.analytics === 'object') {
    if (!local.analytics) {
      local.analytics = { visits: 1, quizClicks: 1 };
    }
    const maxVisits = Math.max(local.analytics.visits || 0, remote.analytics.visits || 0);
    const maxQuiz = Math.max(local.analytics.quizClicks || 0, remote.analytics.quizClicks || 0);
    if (maxVisits !== local.analytics.visits || maxQuiz !== local.analytics.quizClicks) {
      local.analytics.visits = maxVisits;
      local.analytics.quizClicks = maxQuiz;
      local.analytics.lastUpdated = new Date().toISOString();
      changed = true;
    }

    // Merge unique IPs
    const localIps = new Set(local.analytics.uniqueIps || []);
    if (Array.isArray(remote.analytics.uniqueIps)) {
      for (const ip of remote.analytics.uniqueIps) {
        if (!localIps.has(ip)) {
          localIps.add(ip);
          changed = true;
        }
      }
    }
    local.analytics.uniqueIps = Array.from(localIps);
    const maxIps = Math.max(
      localIps.size,
      local.analytics.uniqueIpsCount || 0,
      remote.analytics.uniqueIpsCount || 0,
      1
    );
    if (maxIps !== local.analytics.uniqueIpsCount) {
      local.analytics.uniqueIpsCount = maxIps;
      changed = true;
    }

    if (remote.analytics.tabClicks) {
      if (!local.analytics.tabClicks) local.analytics.tabClicks = {};
      for (const [k, v] of Object.entries(remote.analytics.tabClicks)) {
        local.analytics.tabClicks[k] = Math.max(local.analytics.tabClicks[k] || 0, v as number);
      }
    }

    if (remote.analytics.topicViews) {
      if (!local.analytics.topicViews) local.analytics.topicViews = {};
      for (const [k, v] of Object.entries(remote.analytics.topicViews)) {
        local.analytics.topicViews[k] = Math.max(local.analytics.topicViews[k] || 0, v as number);
      }
    }

    if (remote.analytics.tests) {
      if (!local.analytics.tests) local.analytics.tests = { totalAnswered: 0, correctAnswers: 0, incorrectAnswers: 0, quizzesCompleted: 0 };
      local.analytics.tests.totalAnswered = Math.max(local.analytics.tests.totalAnswered || 0, remote.analytics.tests.totalAnswered || 0);
      local.analytics.tests.correctAnswers = Math.max(local.analytics.tests.correctAnswers || 0, remote.analytics.tests.correctAnswers || 0);
      local.analytics.tests.incorrectAnswers = Math.max(local.analytics.tests.incorrectAnswers || 0, remote.analytics.tests.incorrectAnswers || 0);
      local.analytics.tests.quizzesCompleted = Math.max(local.analytics.tests.quizzesCompleted || 0, remote.analytics.tests.quizzesCompleted || 0);
    }

    if (remote.analytics.openQuestions) {
      if (!local.analytics.openQuestions) {
        local.analytics.openQuestions = { totalSubmitted: 0, meaningfulSubmissions: 0, totalWords: 0, averageWordCount: 0 };
      }
      local.analytics.openQuestions.totalSubmitted = Math.max(local.analytics.openQuestions.totalSubmitted || 0, remote.analytics.openQuestions.totalSubmitted || 0);
      local.analytics.openQuestions.meaningfulSubmissions = Math.max(local.analytics.openQuestions.meaningfulSubmissions || 0, remote.analytics.openQuestions.meaningfulSubmissions || 0);
      local.analytics.openQuestions.totalWords = Math.max(local.analytics.openQuestions.totalWords || 0, remote.analytics.openQuestions.totalWords || 0);
      if (local.analytics.openQuestions.totalSubmitted > 0) {
        local.analytics.openQuestions.averageWordCount = Math.round(local.analytics.openQuestions.totalWords / local.analytics.openQuestions.totalSubmitted);
      }
    }

    if (remote.analytics.podcastStats) {
      if (!local.analytics.podcastStats) {
        local.analytics.podcastStats = { totalPlays: 0, totalCompletes: 0, totalSeconds: 0, averageSeconds: 0 };
      }
      local.analytics.podcastStats.totalPlays = Math.max(local.analytics.podcastStats.totalPlays || 0, remote.analytics.podcastStats.totalPlays || 0);
      local.analytics.podcastStats.totalCompletes = Math.max(local.analytics.podcastStats.totalCompletes || 0, remote.analytics.podcastStats.totalCompletes || 0);
      local.analytics.podcastStats.totalSeconds = Math.max(local.analytics.podcastStats.totalSeconds || 0, remote.analytics.podcastStats.totalSeconds || 0);
      if (local.analytics.podcastStats.totalPlays > 0) {
        local.analytics.podcastStats.averageSeconds = Math.round(local.analytics.podcastStats.totalSeconds / local.analytics.podcastStats.totalPlays);
      }
    }

    if (remote.analytics.videoStats) {
      if (!local.analytics.videoStats) {
        local.analytics.videoStats = { totalPlays: 0, totalCompletes: 0, totalSeconds: 0, averageSeconds: 0 };
      }
      local.analytics.videoStats.totalPlays = Math.max(local.analytics.videoStats.totalPlays || 0, remote.analytics.videoStats.totalPlays || 0);
      local.analytics.videoStats.totalCompletes = Math.max(local.analytics.videoStats.totalCompletes || 0, remote.analytics.videoStats.totalCompletes || 0);
      local.analytics.videoStats.totalSeconds = Math.max(local.analytics.videoStats.totalSeconds || 0, remote.analytics.videoStats.totalSeconds || 0);
      if (local.analytics.videoStats.totalPlays > 0) {
        local.analytics.videoStats.averageSeconds = Math.round(local.analytics.videoStats.totalSeconds / local.analytics.videoStats.totalPlays);
      }
    }
  }

  // 10. Merge Platform CMS Data (11/5 Class Hub)
  if (remote.platform && typeof remote.platform === 'object') {
    // Purge deleted admin account @dgi from remote snapshot before merging
    if (remote.platform.users && typeof remote.platform.users === 'object') {
      for (const [uid, acc] of Object.entries(remote.platform.users as Record<string, any>)) {
        if (uid === 'user_1794331064867_659' || (acc?.username && String(acc.username).trim().toLowerCase() === 'dgi')) {
          delete remote.platform.users[uid];
        }
      }
    }

    const prevSubs = Array.isArray(local.platform?.pushSubscriptions) ? local.platform!.pushSubscriptions! : [];
    const remoteSubs = Array.isArray(remote.platform.pushSubscriptions) ? remote.platform.pushSubscriptions : [];
    const prevVapid = local.platform?.vapidKeys || remote.platform.vapidKeys;

    if (!local.platform) {
      local.platform = remote.platform;
      changed = true;
    } else if ((remote.platform.updatedAt || 0) > (local.platform.updatedAt || 0)) {
      local.platform = remote.platform;
      changed = true;
    }

    if (local.platform) {
      if (prevVapid && !local.platform.vapidKeys) {
        local.platform.vapidKeys = prevVapid;
      }
      if (prevSubs.length > 0 || remoteSubs.length > 0) {
        const mergedMap = new Map<string, PlatformPushSubscription>();
        for (const s of [...remoteSubs, ...prevSubs]) {
          if (s && s.endpoint) mergedMap.set(s.endpoint, s);
        }
        local.platform.pushSubscriptions = Array.from(mergedMap.values());
      }
      if (local.platform.users) {
        for (const [uid, acc] of Object.entries(local.platform.users)) {
          if (uid === 'user_1794331064867_659' || (acc?.username && String(acc.username).trim().toLowerCase() === 'dgi')) {
            delete local.platform.users[uid];
          }
        }
      }
    }
  }

  return changed;
}

export async function syncDatabaseFromGitHub(explicitToken?: string, force: boolean = false): Promise<{ success: boolean; changed: boolean; error?: string }> {
  // If not explicitly forced (e.g. boot-up or manual dev action), protect pending local writes
  if (!force) {
    if (hasPendingLocalChanges || isCommittingToGitHub || (Date.now() - lastLocalWriteTime < 15000)) {
      console.log('[GitHub Sync] Skipped: local in-memory modifications are active/pending commit.');
      return { success: true, changed: false };
    }
  }

  db.isSyncing = true;
  try {
    const token = explicitToken || runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
    const owner = process.env.GITHUB_OWNER || 'TheIulius';
    const repo = process.env.GITHUB_REPO || '11_5Class_Direction';
    const branch = process.env.GITHUB_BRANCH || 'data';
    const filePath = 'data/db.json';
    let remoteData: any = null;

    // Method 1: Check lightweight directory metadata first for sha, then fetch raw file only when needed
    if (token) {
      try {
        const dirRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/data?ref=${branch}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': '11-5-Class-Direction-App',
          },
        });
        let remoteSha: string | null = null;
        if (dirRes.ok) {
          const dirItems: any = await dirRes.json();
          if (Array.isArray(dirItems)) {
            const dbEntry = dirItems.find((item: any) => item?.name === 'db.json');
            if (dbEntry?.sha) remoteSha = dbEntry.sha;
          }
        }
        if (remoteSha && lastSyncedGithubSha === remoteSha && !force) {
          return { success: true, changed: false };
        }
        const rawApiRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3.raw',
            'User-Agent': '11-5-Class-Direction-App',
          },
        });
        if (rawApiRes.ok) {
          const remoteRaw = await rawApiRes.text();
          if (remoteRaw && remoteRaw.trim().startsWith('{')) {
            remoteData = JSON.parse(remoteRaw);
            if (remoteSha) lastSyncedGithubSha = remoteSha;
            console.log('[GitHub Sync] Retrieved latest database via GitHub REST raw API.');
          }
        } else {
          console.warn(`[GitHub Sync] GitHub REST API returned HTTP ${rawApiRes.status}. Attempting fallbacks...`);
        }
      } catch (apiErr: any) {
        console.warn('[GitHub Sync] GitHub REST API request failed:', apiErr?.message || apiErr);
      }
    }

    // Method 1b: Unauthenticated fetch from raw.githubusercontent.com (fast fallback for public repos)
    if (!remoteData) {
      try {
        const rawRes = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`, {
          headers: {
            'User-Agent': '11-5-Class-Direction-App',
            Accept: 'application/json',
          },
        });
        if (rawRes.ok) {
          const rawText = await rawRes.text();
          if (rawText && rawText.trim().startsWith('{')) {
            remoteData = JSON.parse(rawText);
            console.log('[GitHub Sync] Successfully retrieved latest database via raw.githubusercontent.com public URL.');
          }
        }
      } catch (rawErr: any) {
        console.warn('[GitHub Sync] raw.githubusercontent.com fetch failed:', rawErr?.message || rawErr);
      }
    }

    // Method 2: Git CLI fallback (works on Render and local)
    if (!remoteData) {
      try {
        const { execSync } = await import('child_process');
        const gitUrl = token
          ? `https://x-access-token:${token}@github.com/${owner}/${repo}.git`
          : 'origin';
        execSync(`git fetch ${gitUrl} data --depth=1`, { stdio: 'pipe', timeout: 15000 });
        const gitRaw = execSync('git show FETCH_HEAD:data/db.json', {
          encoding: 'utf-8',
          timeout: 15000,
          maxBuffer: 50 * 1024 * 1024,
        });
        if (gitRaw && gitRaw.trim().startsWith('{')) {
          remoteData = JSON.parse(gitRaw);
          console.log('[GitHub Sync] Successfully retrieved latest database via local git CLI fallback.');
        }
      } catch (gitErr: any) {
        console.warn('[GitHub Sync] Git CLI fallback skipped or failed:', gitErr?.message || gitErr);
      }
    }

    if (!remoteData) {
      const errReason = token ? 'Failed to fetch from GitHub API and Git CLI' : 'No GitHub token configured and git CLI fallback failed';
      return { success: false, changed: false, error: errReason };
    }

    if (force) {
      // Direct full database load (initial boot or explicit admin reset)
      const local = db.getData();
      const remoteFinished = (remoteData.fixtures || []).filter((f: any) => f.isFinished).length;
      const localFinished = (local?.fixtures || []).filter((f: any) => f.isFinished).length;
      if (localFinished > remoteFinished) {
        console.warn(`[GitHub Sync] Local has ${localFinished} finished fixtures but remote only has ${remoteFinished}. Merging instead of overwriting.`);
        const changed = mergeDatabases(local, remoteData);
        syncAllFinishedFixturesStats(local);
        if (changed) db.saveSilent();
        return { success: true, changed: true };
      } else {
        db.setData(remoteData);
        syncAllFinishedFixturesStats(db.getData());
        console.log('[GitHub Sync] Remote database loaded into memory (forced).');
        return { success: true, changed: true };
      }
    } else {
      // Safe non-destructive merge that never reverts local squads or approvals
      const local = db.getData();
      const changed = mergeDatabases(local, remoteData);
      syncAllFinishedFixturesStats(local);
      if (changed) {
        db.saveSilent();
        console.log('[GitHub Sync] Remote database merged into memory without clobbering local changes.');
      }
      return { success: true, changed };
    }
  } catch (err: any) {
    console.warn('[GitHub Sync] Error syncing from GitHub:', err?.message || err);
    return { success: false, changed: false, error: err?.message };
  } finally {
    db.isSyncing = false;
  }
}

export async function commitDbToGitHub(message: string, explicitToken?: string): Promise<{ success: boolean; commitUrl?: string; error?: string }> {
  const token = explicitToken || runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
  const owner = process.env.GITHUB_OWNER || 'TheIulius';
  const repo = process.env.GITHUB_REPO || '11_5Class_Direction';
  const branch = process.env.GITHUB_BRANCH || 'data';
  const filePath = 'data/db.json';

  if (!token) {
    return { success: false, error: 'No GitHub token configured' };
  }

  // If already committing, queue another commit after current finishes to avoid SHA 409 conflict
  if (isCommittingToGitHub) {
    pendingCommitAfterCurrent = true;
    pendingCommitReason = message;
    return { success: true };
  }

  isCommittingToGitHub = true;
  try {
    // 1. Fetch lightweight directory listing (~300 bytes) to obtain current db.json SHA without downloading 28MB+ base64
    let sha: string | undefined;
    const dirRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/data?ref=${branch}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': '11-5-Class-Direction-App',
      },
    });
    if (dirRes.ok) {
      const dirItems: any = await dirRes.json();
      if (Array.isArray(dirItems)) {
        const dbEntry = dirItems.find((item: any) => item?.name === 'db.json');
        if (dbEntry?.sha) sha = dbEntry.sha;
      }
    }

    // Only download & merge remote db.json if remote SHA actually diverged from our last known SHA
    if (sha && sha !== lastSyncedGithubSha) {
      try {
        const rawRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3.raw',
            'User-Agent': '11-5-Class-Direction-App',
          },
        });
        if (rawRes.ok) {
          const remoteRaw = await rawRes.text();
          if (remoteRaw && remoteRaw.trim().startsWith('{')) {
            const remoteData = JSON.parse(remoteRaw);
            const local = db.getData();
            const changed = mergeDatabases(local, remoteData);
            if (changed) {
              console.log('[GitHub Commit Guard] Merged remote changes into local database before committing.');
              db.saveSilent();
            }
          }
        }
      } catch (mergeErr) {
        console.warn('[GitHub Commit Guard] Non-fatal error merging remote data:', mergeErr);
      }
    }

    // 2. Commit the live in-memory database directly to GitHub (compact JSON reduces transfer & heap size)
    const contentStr = JSON.stringify(db.getData());
    const base64Content = Buffer.from(contentStr, 'utf-8').toString('base64');

    const commitMsg = message.includes('[skip ci]') ? message : `${message} [skip ci]`;
    const putRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': '11-5-Class-Direction-App',
      },
      body: JSON.stringify({
        message: commitMsg,
        content: base64Content,
        sha,
        branch,
      }),
    });

    const putJson: any = await putRes.json();
    if (!putRes.ok) {
      console.warn('Auto-commit to GitHub failed:', putJson?.message || putJson);
      return { success: false, error: putJson?.message || 'Failed to commit to GitHub' };
    }

    if (putJson?.content?.sha) {
      lastSyncedGithubSha = putJson.content.sha;
    }
    console.log(`Successfully committed database to GitHub: "${commitMsg}"`);
    hasPendingLocalChanges = false;
    return { success: true, commitUrl: putJson.commit?.html_url };
  } catch (err: any) {
    console.warn('GitHub auto-sync error:', err);
    return { success: false, error: err?.message || 'Sync error' };
  } finally {
    isCommittingToGitHub = false;
    if (pendingCommitAfterCurrent) {
      pendingCommitAfterCurrent = false;
      const nextReason = pendingCommitReason;
      setTimeout(() => {
        commitDbToGitHub(nextReason);
      }, 300);
    }
  }
}

let scheduledSyncDueAt = 0;

export function scheduleAutoSyncToGitHub(reason: string, immediate: boolean = false, customDelay?: number) {
  hasPendingLocalChanges = true;
  lastLocalWriteTime = Date.now();

  const token = runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
  if (!token) return;

  const delay = customDelay !== undefined ? customDelay : (immediate ? 50 : 2500); // 2.5s debounce for batch edits
  const dueAt = Date.now() + delay;

  // Do not push back an already-scheduled earlier sync with a low-priority long delay (e.g. analytics 120s)
  if (autoSyncTimer && scheduledSyncDueAt > 0 && dueAt > scheduledSyncDueAt + 500) {
    return;
  }

  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  scheduledSyncDueAt = dueAt;
  autoSyncTimer = setTimeout(async () => {
    autoSyncTimer = null;
    scheduledSyncDueAt = 0;
    try {
      await commitDbToGitHub(`Data sync: ${reason}`);
    } catch (e) {
      console.warn('Background auto-sync failed:', e);
    }
  }, delay);
}

// Automatically sync all database saves (user registrations, squads, transfers, match events) to GitHub
db.setOnSaveCallback((reason) => {
  scheduleAutoSyncToGitHub(reason || 'Data updated');
});

// Check Server Auto-Sync Status
app.get('/api/admin/db/sync-status', (req: Request, res: Response) => {
  const hasToken = Boolean(runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken());
  res.json({
    hasServerToken: hasToken,
    owner: process.env.GITHUB_OWNER || 'TheIulius',
    repo: process.env.GITHUB_REPO || '11_5Class_Direction',
    branch: process.env.GITHUB_BRANCH || 'data',
  });
});

// Set or Update Server Token in Memory & Disk
app.post('/api/admin/db/set-token', (req: Request, res: Response) => {
  const { token } = req.body;
  if (token && typeof token === 'string' && token.trim().length > 0) {
    saveStoredGithubToken(token.trim());
    return res.json({ success: true, message: 'Server GitHub token activated! Auto-sync is now active.' });
  }
  saveStoredGithubToken('');
  res.json({ success: true, message: 'Server GitHub token cleared.' });
});

// 11c. Sync / Commit Database directly to GitHub
app.post('/api/admin/db/sync-github', async (req: Request, res: Response) => {
  const token = req.body.token || runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
  if (req.body.token && !runtimeGithubToken) {
    saveStoredGithubToken(req.body.token.trim());
  }

  if (!token) {
    return res.status(400).json({
      error: 'GitHub Personal Access Token required. Provide token or set GITHUB_TOKEN on server.',
    });
  }

  const result = await commitDbToGitHub(req.body.message || 'Update database from Dev Portal', token);
  if (!result.success) {
    return res.status(500).json({ error: result.error });
  }

  return res.json({
    success: true,
    message: 'Successfully committed database to GitHub!',
    commitUrl: result.commitUrl,
  });
});

// 11b. Developer Admin: Add Game / Fixture
app.post('/api/admin/fixture/add', (req: Request, res: Response) => {
  const { gameweek, homeClubId, awayClubId, homeScore, awayScore, isFinished, isLive, kickoffTime } = req.body;
  if (!gameweek || !homeClubId || !awayClubId) {
    return res.status(400).json({ error: 'gameweek, homeClubId, and awayClubId are required' });
  }
  const data = db.getData();
  const id = `fix_gw${gameweek}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  const newFixture: Fixture = {
    id,
    gameweek: parseInt(gameweek, 10),
    homeClubId,
    awayClubId,
    homeScore: homeScore !== undefined && homeScore !== null && homeScore !== '' ? parseInt(homeScore, 10) : null,
    awayScore: awayScore !== undefined && awayScore !== null && awayScore !== '' ? parseInt(awayScore, 10) : null,
    isFinished: !!isFinished,
    isLive: !!isLive,
    kickoffTime: kickoffTime || 'TBD',
  };
  data.fixtures.push(newFixture);
  db.save();
  scheduleAutoSyncToGitHub(`Added GW ${gameweek} match`);
  res.json({ success: true, fixture: newFixture, fixtures: data.fixtures });
});

// 11c. Developer Admin: Update Game / Fixture
app.post('/api/admin/fixture/update', (req: Request, res: Response) => {
  const { id, updates } = req.body;
  if (!id || !updates) {
    return res.status(400).json({ error: 'id and updates are required' });
  }
  const data = db.getData();
  const fix = data.fixtures.find((f) => f.id === id);
  if (!fix) {
    return res.status(404).json({ error: 'Fixture not found' });
  }
  Object.assign(fix, updates);
  db.save();
  scheduleAutoSyncToGitHub(`Updated match fixture ${id}`);
  res.json({ success: true, fixture: fix, fixtures: data.fixtures });
});

// 11d. Developer Admin: Delete Game / Fixture
app.post('/api/admin/fixture/delete', (req: Request, res: Response) => {
  const { id } = req.body;
  if (!id) {
    return res.status(400).json({ error: 'id is required' });
  }
  const data = db.getData();
  data.fixtures = data.fixtures.filter((f) => f.id !== id);
  db.save();
  scheduleAutoSyncToGitHub(`Deleted match fixture ${id}`);
  res.json({ success: true, fixtures: data.fixtures });
});

// 11e. Developer Admin: Add School Club / Team
app.post('/api/admin/club/add', (req: Request, res: Response) => {
  const { id, name, shortName, primaryColor, secondaryColor, textColor } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Team name is required' });
  }
  const data = db.getData();
  if (!data.clubs) data.clubs = { ...CLUBS };
  const clubId = id || `SCH_${name.trim().replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`;
  const newClub: Club = {
    id: clubId,
    name: name.trim(),
    shortName: shortName?.trim() || name.trim().slice(0, 4).toUpperCase(),
    primaryColor: primaryColor || '#37003c',
    secondaryColor: secondaryColor || '#00ff87',
    textColor: textColor || '#ffffff',
  };
  data.clubs[clubId] = newClub;
  db.save();
  scheduleAutoSyncToGitHub(`Added team ${newClub.name}`);
  res.json({ success: true, club: newClub, clubs: data.clubs });
});



// 11d. Developer Admin: List Registered Users (Instant in-memory lookup)
app.get('/api/admin/users', (req: Request, res: Response) => {
  const data = db.getData();
  const usersList = Object.values(data.users || {}).map((u) => {
    const isAdmin = isUserAdmin(u.username) || u.role === 'admin' || Boolean(u.isAdmin);
    const isReferee = Boolean(u.role === 'ref' || u.isReferee);
    const mgr = data.managers?.[u.id];
    const isUnlocked = isManagerLineupUnlocked(mgr, data);
    const unlockedUntil = mgr?.unlockedUntil || mgr?.squad?.unlockedUntil || null;
    return {
      id: u.id,
      username: u.username,
      email: u.email,
      managerName: u.managerName,
      teamName: u.teamName,
      createdAt: u.createdAt,
      role: u.role || (isAdmin ? 'admin' : isReferee ? 'ref' : 'user'),
      isAdmin,
      isReferee,
      isApproved: isAdmin || Boolean(u.isApproved),
      grade: u.grade,
      parallel: u.parallel,
      realName: u.realName,
      showRealNamePublicly: u.showRealNamePublicly,
      isLineupUnlocked: isUnlocked,
      unlockedUntil,
    };
  });
  res.json({ success: true, users: usersList });
});

// Developer Admin: Explicitly Pull / Reload Database from GitHub
app.post('/api/admin/db/pull-github', async (req: Request, res: Response) => {
  const token = req.body.token || runtimeGithubToken || process.env.GITHUB_TOKEN;
  const result = await syncDatabaseFromGitHub(token, true);
  if (!result.success) {
    return res.status(500).json({ error: result.error || 'Failed to pull from GitHub' });
  }
  return res.json({ success: true, message: 'Database reloaded from GitHub data branch!' });
});

// 11e. Developer Admin: Approve / Unapprove User Account
app.post('/api/admin/user/approve', (req: Request, res: Response) => {
  const { userId, username, isApproved } = req.body;
  const data = db.getData();
  if (!data.users) data.users = {};

  const clean = (username || '').trim().toLowerCase();
  const user = Object.values(data.users).find(
    (u) => (userId && u.id === userId) || (clean && u.username.toLowerCase() === clean)
  );

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  const newStatus = typeof isApproved === 'boolean' ? isApproved : true;
  user.isApproved = newStatus;
  db.save();

  scheduleAutoSyncToGitHub(`Admin ${newStatus ? 'approved' : 'unapproved'} user @${user.username}`, true);

  res.json({
    success: true,
    message: `Account @${user.username} (${user.managerName}) is now ${newStatus ? 'Approved' : 'Pending Approval'}.`,
    user: {
      id: user.id,
      username: user.username,
      managerName: user.managerName,
      teamName: user.teamName,
      isApproved: user.isApproved,
    },
  });
});

// 11f. Developer Admin: Set User Role (Admin / Ref / Regular User)
app.post('/api/admin/user/set-role', (req: Request, res: Response) => {
  const { userId, username, role, isReferee } = req.body;
  const data = db.getData();
  if (!data.users) data.users = {};

  const clean = (username || '').trim().toLowerCase();
  const user = Object.values(data.users).find(
    (u) => (userId && u.id === userId) || (clean && u.username.toLowerCase() === clean)
  );

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  // Prevent demoting primary administrators
  if ((user.username === 'theiulius' || user.username === 'chaga') && role && role !== 'admin') {
    return res.status(400).json({ error: 'Cannot change role of primary tournament administrators.' });
  }

  const targetRole: 'admin' | 'ref' | 'user' = role || (isReferee ? 'ref' : 'user');
  user.role = targetRole;
  user.isAdmin = targetRole === 'admin';
  user.isReferee = targetRole === 'ref' || Boolean(isReferee);
  if (targetRole === 'admin') {
    user.isApproved = true;
  }

  if (data.managers && data.managers[user.id]) {
    data.managers[user.id].role = targetRole;
    data.managers[user.id].isAdmin = user.isAdmin;
    data.managers[user.id].isReferee = user.isReferee;
    if (targetRole === 'admin') {
      data.managers[user.id].isApproved = true;
    }
  }

  db.save();
  scheduleAutoSyncToGitHub(`Admin set role of @${user.username} to ${targetRole}`, true);

  res.json({
    success: true,
    message: `@${user.username} (${user.managerName}) is now ${targetRole === 'ref' ? 'a trusted Referee (მსაჯი)' : targetRole === 'admin' ? 'an Admin' : 'a Regular Manager'}.`,
    user: {
      id: user.id,
      username: user.username,
      managerName: user.managerName,
      teamName: user.teamName,
      role: user.role,
      isAdmin: user.isAdmin,
      isReferee: user.isReferee,
      isApproved: user.isApproved,
    },
  });
});

// --- Player Profile Picture Suggestion & Admin Approval ---

// Any authenticated manager can suggest/upload a photo for a player
app.post('/api/player/photo/suggest', (req: Request, res: Response) => {
  const { playerId, photoUrl } = req.body;
  if (!playerId || !photoUrl) {
    return res.status(400).json({ error: 'playerId and photoUrl are required' });
  }

  const data = db.getData();
  const player = data.players[playerId];
  if (!player) {
    return res.status(404).json({ error: 'Player not found' });
  }

  // Identify submitting user from auth token or x-auth-username header
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const rawHeader = (req.headers['x-auth-username'] as string | undefined)?.trim();
  let usernameHeader = rawHeader;
  try {
    if (rawHeader) usernameHeader = decodeURIComponent(rawHeader);
  } catch (e) {}

  const user = token
    ? Object.values(data.users || {}).find((u) => u.token === token)
    : usernameHeader
    ? Object.values(data.users || {}).find((u) => u.username.toLowerCase() === usernameHeader.toLowerCase())
    : null;

  const isAdmin =
    (user && (isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isAdmin))) ||
    (usernameHeader && isUserAdmin(usernameHeader)) ||
    req.headers['x-admin-password'] === ADMIN_PASSWORD;

  const suggestedBy = user ? `@${user.username}` : usernameHeader ? `@${usernameHeader}` : (req.body.suggestedBy || 'manager');

  // If submitting user is an administrator, attach photo DIRECTLY without additional approval!
  if (isAdmin) {
    player.photoUrl = photoUrl;
    delete player.pendingPhotoUrl;
    if (Array.isArray(data.pendingPhotos)) {
      data.pendingPhotos = data.pendingPhotos.filter((p: any) => p.playerId !== playerId);
    }
    db.save();
    scheduleAutoSyncToGitHub(`Admin ${suggestedBy} set photo for player ${player.webName}`, true);
    return res.json({
      success: true,
      message: `Profile picture attached directly for ${player.webName}!`,
      photoUrl,
      isAdminDirect: true,
    });
  }

  if (!Array.isArray(data.pendingPhotos)) data.pendingPhotos = [];

  const photoEntry = {
    id: `photo_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    playerId,
    photoUrl,
    suggestedBy,
    suggestedAt: new Date().toISOString(),
  };

  data.pendingPhotos.push(photoEntry);
  player.pendingPhotoUrl = photoUrl;

  db.save();
  scheduleAutoSyncToGitHub(`User ${suggestedBy} suggested photo for player ${player.webName}`);

  res.json({
    success: true,
    message: 'Photo submitted! Administrators will review and approve it shortly.',
    pendingPhoto: photoEntry,
    isAdminDirect: false,
  });
});

// Admin: Remove player photo
app.post('/api/admin/player-photo/remove', (req: Request, res: Response) => {
  const { playerId } = req.body;
  if (!playerId) {
    return res.status(400).json({ error: 'playerId is required' });
  }

  const data = db.getData();
  const player = data.players[playerId];
  if (!player) {
    return res.status(404).json({ error: 'Player not found' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const rawAdminHeader = (req.headers['x-auth-username'] as string | undefined)?.trim();
  let usernameHeader = rawAdminHeader;
  try {
    if (rawAdminHeader) usernameHeader = decodeURIComponent(rawAdminHeader);
  } catch (e) {}

  const user = token
    ? Object.values(data.users || {}).find((u) => u.token === token)
    : usernameHeader
    ? Object.values(data.users || {}).find((u) => u.username.toLowerCase() === usernameHeader.toLowerCase())
    : null;

  const isAdmin =
    (user && (isUserAdmin(user.username) || user.role === 'admin' || Boolean(user.isAdmin))) ||
    (usernameHeader && isUserAdmin(usernameHeader)) ||
    req.headers['x-admin-password'] === ADMIN_PASSWORD;

  if (!isAdmin) {
    return res.status(403).json({ error: 'Admin authorization required to remove player photo' });
  }

  delete player.photoUrl;
  delete player.pendingPhotoUrl;
  if (data.pendingPhotos) {
    data.pendingPhotos = data.pendingPhotos.filter((p: any) => p.playerId !== playerId);
  }

  db.save();
  scheduleAutoSyncToGitHub(`Admin @${user?.username || usernameHeader || 'admin'} removed photo for player ${player.webName}`, true);

  res.json({
    success: true,
    message: `Profile picture removed for ${player.webName}`,
  });
});

// Admin: List all pending player photos
app.get('/api/admin/player-photos', (req: Request, res: Response) => {
  const data = db.getData();
  res.json({
    success: true,
    pendingPhotos: data.pendingPhotos || [],
  });
});

// Admin: Approve or Reject a player photo
app.post('/api/admin/player-photo/review', (req: Request, res: Response) => {
  const { photoId, approve } = req.body;
  if (!photoId) {
    return res.status(400).json({ error: 'photoId is required' });
  }

  const data = db.getData();
  if (!data.pendingPhotos) data.pendingPhotos = [];

  const idx = data.pendingPhotos.findIndex((p: any) => p.id === photoId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Pending photo not found' });
  }

  const item = data.pendingPhotos[idx];
  const player = data.players[item.playerId];

  if (approve) {
    if (player) {
      player.photoUrl = item.photoUrl;
      delete player.pendingPhotoUrl;
    }
  } else {
    if (player && player.pendingPhotoUrl === item.photoUrl) {
      delete player.pendingPhotoUrl;
    }
  }

  data.pendingPhotos.splice(idx, 1);
  db.save();

  scheduleAutoSyncToGitHub(`Admin ${approve ? 'approved' : 'rejected'} photo for player ${player?.webName || item.playerId}`, true);

  res.json({
    success: true,
    message: approve ? `Photo approved for ${player?.webName || 'player'}!` : 'Photo rejected.',
    photoUrl: approve ? item.photoUrl : null,
  });
});

// 11e. Developer Admin: Reset User Password
app.post('/api/admin/user/reset-password', (req: Request, res: Response) => {
  const { username, newPassword } = req.body;
  if (!username || !newPassword) {
    return res.status(400).json({ error: 'Username and new password are required' });
  }
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters long' });
  }

  const data = db.getData();
  if (!data.users) data.users = {};

  const clean = username.trim().toLowerCase();
  const user = Object.values(data.users).find(
    (u) =>
      u.username.toLowerCase() === clean ||
      (u.email && u.email.toLowerCase() === clean) ||
      u.id === username
  );

  if (!user) {
    return res.status(404).json({ error: `User "${username}" not found in database` });
  }

  const pwd = hashPassword(newPassword);
  user.passwordHash = pwd.hash;
  user.salt = pwd.salt;
  user.token = undefined; // Invalidate previous session token to require fresh login
  db.save();

  res.json({
    success: true,
    message: `Password for @${user.username} (${user.managerName}) was reset successfully!`,
    user: {
      id: user.id,
      username: user.username,
      managerName: user.managerName,
      teamName: user.teamName,
    },
  });
});

// 11f. Developer Admin: Add New User Account
app.post('/api/admin/user/create', (req: Request, res: Response) => {
  const { username, password, managerName, teamName, email, isApproved, role } = req.body;
  if (!username || !password || !managerName || !teamName) {
    return res.status(400).json({ error: 'Username, password, manager name and team name are required.' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters long.' });
  }

  const data = db.getData();
  if (!data.users) data.users = {};
  if (!data.managers) data.managers = {};

  const cleanUser = username.trim().toLowerCase();
  const cleanEmail = (email || `${cleanUser}@fantasy.pl`).trim().toLowerCase();

  const existing = Object.values(data.users).find(
    (u) => u.username.toLowerCase() === cleanUser || (u.email && u.email.toLowerCase() === cleanEmail)
  );
  if (existing) {
    return res.status(400).json({ error: `Username "${cleanUser}" or email is already taken.` });
  }

  const id = 'user_' + Date.now();
  const pwd = hashPassword(password);
  const isAdm = role === 'admin' || isUserAdmin(cleanUser);
  const approved = isAdm || (typeof isApproved === 'boolean' ? isApproved : true);

  const newUser: UserAccount = {
    id,
    username: cleanUser,
    email: cleanEmail,
    passwordHash: pwd.hash,
    salt: pwd.salt,
    managerName: managerName.trim(),
    teamName: teamName.trim(),
    createdAt: new Date().toISOString(),
    role: isAdm ? 'admin' : 'user',
    isAdmin: isAdm,
    isApproved: approved,
  };

  const newManager: ManagerProfile = {
    id,
    managerName: managerName.trim(),
    teamName: teamName.trim(),
    squad: {
      teamName: teamName.trim(),
      managerName: managerName.trim(),
      players: [],
      bank: INITIAL_BUDGET,
      freeTransfers: 1,
      transfersMadeThisGW: 0,
      activeChip: null,
      usedChips: { triple_captain: false, bench_boost: false, wildcard: false },
    },
    joinedAt: new Date().toISOString(),
  };

  data.users[id] = newUser;
  data.managers[id] = newManager;

  if (Array.isArray(data.deletedUserIds)) {
    data.deletedUserIds = data.deletedUserIds.filter((did) => did !== id);
  }

  // Add to Global League
  const globalLeague = data.leagues?.find((l) => l.isGlobal);
  if (globalLeague) {
    globalLeague.members.push({
      id,
      managerName: newManager.managerName,
      teamName: newManager.teamName,
      totalPoints: 0,
      gwPoints: 0,
      rank: globalLeague.members.length + 1,
      previousRank: globalLeague.members.length + 1,
    });
  }

  db.save();
  scheduleAutoSyncToGitHub(`Admin created user @${cleanUser}`);

  res.json({
    success: true,
    message: `Account for @${cleanUser} (${newManager.managerName}) created successfully!`,
    user: {
      id: newUser.id,
      username: newUser.username,
      managerName: newUser.managerName,
      teamName: newUser.teamName,
      email: newUser.email,
      role: newUser.role,
      isAdmin: newUser.isAdmin,
      isApproved: newUser.isApproved,
    },
  });
});

// 11g. Developer Admin: Remove User Account
app.post('/api/admin/user/delete', (req: Request, res: Response) => {
  const { userId, username } = req.body;
  const data = db.getData();
  if (!data.users) data.users = {};

  const clean = (username || '').trim().toLowerCase();
  const user = Object.values(data.users).find(
    (u) => (userId && u.id === userId) || (clean && u.username.toLowerCase() === clean)
  );

  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  if (isUserAdmin(user.username) || user.username === 'theiulius' || user.username === 'chaga') {
    return res.status(403).json({ error: `Cannot delete protected moderator account @${user.username}.` });
  }

  const targetId = user.id;
  const targetUsername = user.username;

  // 1. Delete user
  delete data.users[targetId];

  // 2. Delete manager
  if (data.managers) {
    delete data.managers[targetId];
  }

  // 3. Remove from all leagues
  if (data.leagues) {
    data.leagues.forEach((l) => {
      if (l.members) {
        l.members = l.members.filter((m) => m.id !== targetId);
      }
    });
  }

  // 4. Record tombstone in deletedUserIds so 2-way sync does not revive it
  if (!Array.isArray(data.deletedUserIds)) {
    data.deletedUserIds = [];
  }
  if (!data.deletedUserIds.includes(targetId)) {
    data.deletedUserIds.push(targetId);
  }

  db.save();
  scheduleAutoSyncToGitHub(`Admin deleted user @${targetUsername}`);

  res.json({
    success: true,
    message: `User @${targetUsername} has been permanently deleted.`,
  });
});

// 11h. Developer Admin: Reset User's Everything (Squad, Points, Chips, Transfers)
app.post('/api/admin/user/reset', (req: Request, res: Response) => {
  const { userId, username, newPassword } = req.body;
  const data = db.getData();
  if (!data.users) data.users = {};

  const clean = (username || '').trim().toLowerCase();
  const user = Object.values(data.users).find(
    (u) => (userId && u.id === userId) || (clean && u.username.toLowerCase() === clean)
  );

  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  const targetId = user.id;

  // 1. Reset Manager profile & squad
  if (data.managers && data.managers[targetId]) {
    const m = data.managers[targetId];
    m.teamName = user.teamName;
    m.managerName = user.managerName;
    m.squad = {
      teamName: user.teamName,
      managerName: user.managerName,
      players: [],
      bank: INITIAL_BUDGET,
      freeTransfers: 1,
      transfersMadeThisGW: 0,
      activeChip: null,
      usedChips: {
        triple_captain: false,
        bench_boost: false,
        wildcard: false,
      },
    };
  }

  // 2. Reset points and lineup in all leagues
  if (data.leagues) {
    data.leagues.forEach((l) => {
      if (l.members) {
        const mem = l.members.find((m) => m.id === targetId);
        if (mem) {
          mem.totalPoints = 0;
          mem.gwPoints = 0;
          mem.activeChip = null;
          mem.lineup = [];
          mem.teamName = user.teamName;
          mem.managerName = user.managerName;
        }
      }
    });
  }

  // 3. Optional password reset
  if (newPassword && newPassword.length >= 4) {
    const pwd = hashPassword(newPassword);
    user.passwordHash = pwd.hash;
    user.salt = pwd.salt;
  }

  // Invalidate current session
  user.token = undefined;

  db.save();
  scheduleAutoSyncToGitHub(`Admin reset everything for user @${user.username}`);

  res.json({
    success: true,
    message: `Everything for @${user.username} (${user.managerName}) has been reset: squad emptied, bank £${INITIAL_BUDGET.toFixed(1)}m, chips and points reset to 0.`,
  });
});

/**
 * Helper to compute the live breakdown of all managers who made GW2 transfers
 */
export function getLiveTransfersBreakdown(data: any) {
  const managers = Object.values(data.managers || {}) as any[];
  const list: any[] = [];
  const allEligible: any[] = [];

  for (const m of managers) {
    const squad = m.squad;
    if (!squad) continue;

    const gw1Squad = squad.gameweekSquads?.['1'] || [];
    const hadGW1 = Array.isArray(gw1Squad) && gw1Squad.length === 9;
    const currentPlayers = squad.players || [];

    let netTransfers = 0;
    if (hadGW1 && currentPlayers.length === 9) {
      const gw1Ids = new Set(gw1Squad.map((p: any) => p.playerId));
      netTransfers = currentPlayers.filter((p: any) => !gw1Ids.has(p.playerId)).length;
    }
    const recorded = Number(squad.transfersMadeThisGW || 0);

    const gw1Calc = hadGW1
      ? calculateGameweekSquadPoints(
          gw1Squad,
          data.players,
          1,
          squad.gameweekChips?.['1'] || null,
          0,
          1,
          data.fixtures,
          true
        )
      : { grossPoints: 0 };

    const summary = {
      id: m.id,
      managerName: m.managerName,
      teamName: m.teamName,
      grade: m.grade || data.users?.[m.id]?.grade,
      parallel: m.parallel || data.users?.[m.id]?.parallel,
      realName: m.realName || data.users?.[m.id]?.realName,
      chip: squad.activeChip || 'none',
      gw1Gross: gw1Calc.grossPoints,
      netDiff: netTransfers,
      recordedTransfers: recorded,
      startFT: squad.startFreeTransfers ?? (hadGW1 ? 2 : 1),
      remainingFT: squad.freeTransfers ?? (hadGW1 ? 2 : 1),
      penalty: squad.accumulatedTransferPenalties || 0,
      totalPoints: m.totalPoints ?? gw1Calc.grossPoints,
      gwPoints: m.gwPoints ?? 0,
      hadGW1,
      canReset: hadGW1 && (netTransfers > 0 || recorded > 0 || (squad.accumulatedTransferPenalties || 0) > 0 || Boolean(squad.activeChip)),
      isAtGW1Baseline: hadGW1 && netTransfers === 0 && recorded === 0 && (squad.accumulatedTransferPenalties || 0) === 0 && !squad.activeChip,
    };

    if (hadGW1) {
      allEligible.push(summary);
    }

    if (netTransfers > 0 || recorded > 0 || (squad.accumulatedTransferPenalties || 0) > 0 || squad.activeChip) {
      list.push(summary);
    }
  }

  list.sort((a, b) => b.penalty - a.penalty || b.recordedTransfers - a.recordedTransfers || b.totalPoints - a.totalPoints);
  allEligible.sort((a, b) => a.managerName.localeCompare(b.managerName));

  return { list, allEligible };
}

// 11i. Developer Admin: Live Breakdown of Managers who made GW2 Transfers
app.get('/api/admin/transfers-breakdown', (req: Request, res: Response) => {
  const data = db.getData();
  const breakdown = getLiveTransfersBreakdown(data);
  res.json({ success: true, ...breakdown });
});

// 11j. Developer Admin: Reset Individual Manager's Transfers Back to GW1 Locked State
app.post('/api/admin/manager/reset-to-gw1', (req: Request, res: Response) => {
  const { managerId } = req.body;
  if (!managerId) {
    return res.status(400).json({ error: 'managerId is required' });
  }

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) {
    return res.status(404).json({ error: 'Manager not found' });
  }

  const gw1Squad = manager.squad.gameweekSquads?.['1'];
  if (!gw1Squad || !Array.isArray(gw1Squad) || gw1Squad.length !== 9) {
    return res.status(400).json({
      error: `Manager ${manager.managerName} (${manager.teamName}) has no valid GW1 locked lineup snapshot.`,
    });
  }

  // 1. Restore exact locked GW1 players (starters, benchOrder, captain, vice-captain)
  manager.squad.players = JSON.parse(JSON.stringify(gw1Squad));

  // 2. Recalculate bank based on restored squad
  const totalCost = manager.squad.players.reduce(
    (sum: number, sp: any) => sum + (data.players?.[sp.playerId]?.cost || 0),
    0
  );
  manager.squad.bank = Math.max(0, Math.round((INITIAL_BUDGET - totalCost) * 10) / 10);

  // 3. Reset transfer counts and restore 2 Free Transfers for GW2 (Rule 5A & Rule 6)
  manager.squad.transfersMadeThisGW = 0;
  manager.squad.startFreeTransfers = 2;
  manager.squad.freeTransfers = 2;

  // 4. Reset GW2 transfer penalties to 0
  if (!manager.squad.gwTransferPenalties) manager.squad.gwTransferPenalties = {};
  manager.squad.gwTransferPenalties[2] = 0;
  manager.squad.gwTransferPenalties[1] = 0;
  manager.squad.accumulatedTransferPenalties = 0;

  // 5. Revert any chips activated in GW2
  if (manager.squad.activeChip) {
    const chip = manager.squad.activeChip;
    manager.squad.activeChip = null;
    if (manager.squad.usedChips && manager.squad.gameweekChips?.['1'] !== chip) {
      manager.squad.usedChips[chip] = false;
    }
  }
  if (manager.squad.gameweekChips) {
    delete manager.squad.gameweekChips[2];
  }

  // 6. Recalculate league points, ranks, and totalPoints
  recalculateAllManagersLeaguePoints(data);

  db.save(`Reset manager ${manager.managerName} (${manager.teamName}) transfers back to GW1 locked state`);
  scheduleAutoSyncToGitHub(`Admin reset ${manager.managerName} transfers to GW1 state`, true);

  const breakdown = getLiveTransfersBreakdown(data);
  res.json({
    success: true,
    message: `${manager.managerName} (${manager.teamName}) წარმატებით დაბრუნდა GW1-ის შემადგენლობაზე, ქულებსა (სრული ${manager.totalPoints} ქულა) და 2 უფასო ტრანსფერზე!`,
    manager,
    ...breakdown,
  });
});

// 12g. Admin: Toggle or Time-extend Manager Lineup Unlock Override
app.post('/api/admin/manager/unlock-lineup', (req: Request, res: Response) => {
  const { managerId, isUnlocked, durationMinutes, unlockedUntil } = req.body;
  if (!managerId) {
    return res.status(400).json({ error: 'managerId is required' });
  }

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) {
    return res.status(404).json({ error: 'Manager not found' });
  }

  let finalUntil: string | null = null;
  let finalUnlocked: boolean = Boolean(isUnlocked);

  if (finalUnlocked) {
    if (typeof durationMinutes === 'number' && durationMinutes > 0) {
      finalUntil = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();
    } else if (unlockedUntil) {
      finalUntil = unlockedUntil;
    } else {
      finalUntil = null; // Indefinite unlock
    }
  } else {
    finalUnlocked = false;
    finalUntil = null;
  }

  manager.isLineupUnlocked = finalUnlocked;
  manager.unlockedUntil = finalUntil;
  manager.squad.isLineupUnlocked = finalUnlocked;
  manager.squad.unlockedUntil = finalUntil;

  db.save();
  const timeDesc = finalUntil ? `until ${new Date(finalUntil).toLocaleTimeString()}` : (finalUnlocked ? 'indefinitely' : 'locked');
  commitDbToGitHub(`Admin update: Admin set lineup unlock for manager ${manager.managerName} (${timeDesc}) [skip ci]`).catch(console.error);

  res.json({
    success: true,
    message: finalUnlocked
      ? `მენეჯერის (${manager.managerName}) შემადგენლობა წარმატებით განიბლოკა ${finalUntil ? `(${durationMinutes ? `${durationMinutes} წუთით` : ''})` : 'მუდმივად'}!`
      : `მენეჯერის (${manager.managerName}) შემადგენლობა დაბლოკილია.`,
    manager: {
      ...manager,
      isLineupUnlocked: isManagerLineupUnlocked(manager, data),
      unlockedUntil: finalUntil,
      squad: {
        ...manager.squad,
        isLineupUnlocked: isManagerLineupUnlocked(manager, data),
        unlockedUntil: finalUntil,
      },
    },
  });
});

// 11k. Developer Admin: Remediate Illegal Players (Refund and remove from all managers)
app.post('/api/admin/remediate-illegal-players', (req: Request, res: Response) => {
  const data = db.getData();
  const modified = applyPositionChangesAndRemediation(data);
  if (modified) {
    recalculateAllManagersLeaguePoints(data);
    db.save('Remediate illegal players: removed position-changed players and refunded bank');
    scheduleAutoSyncToGitHub('Remediated illegal players and refunded bank to all managers', true);
  }
  res.json({ success: true, modified, message: 'Illegal players remediated and bank refunded successfully.' });
});

// 11l. Developer Admin: Adjust Manager Bank, Free Transfers, Points, Chips
app.post('/api/admin/manager/adjust', (req: Request, res: Response) => {
  const {
    managerId,
    bank,
    bankDelta,
    freeTransfers,
    freeTransfersDelta,
    pointsDelta,
    activeChip,
    usedChips,
  } = req.body;

  if (!managerId) return res.status(400).json({ error: 'managerId is required' });

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) return res.status(404).json({ error: 'Manager not found' });

  // 1. Bank adjustments
  if (typeof bank === 'number') {
    manager.squad.bank = Math.round(bank * 10) / 10;
  } else if (typeof bankDelta === 'number') {
    manager.squad.bank = Math.round(((manager.squad.bank || 0) + bankDelta) * 10) / 10;
  }

  // 2. Free Transfers adjustments
  if (typeof freeTransfers === 'number') {
    manager.squad.freeTransfers = Math.max(0, freeTransfers);
    manager.squad.startFreeTransfers = Math.max(0, freeTransfers);
  } else if (typeof freeTransfersDelta === 'number') {
    manager.squad.freeTransfers = Math.max(0, (manager.squad.freeTransfers || 0) + freeTransfersDelta);
    manager.squad.startFreeTransfers = Math.max(0, (manager.squad.startFreeTransfers || 0) + freeTransfersDelta);
  }

  // 3. Points adjustment
  if (typeof pointsDelta === 'number') {
    manager.bonusPointsAdjustment = (manager.bonusPointsAdjustment || 0) + pointsDelta;
  }

  // 4. Active Chip
  if (activeChip !== undefined) {
    const currentGWKey = data.currentGW || 1;
    manager.squad.activeChip = activeChip;
    if (activeChip) {
      if (!manager.squad.gameweekChips) manager.squad.gameweekChips = {};
      manager.squad.gameweekChips[currentGWKey] = activeChip;
    } else {
      if (manager.squad.gameweekChips) {
        delete manager.squad.gameweekChips[currentGWKey];
      }
    }
  }

  // 5. Used Chips
  if (usedChips && typeof usedChips === 'object') {
    manager.squad.usedChips = {
      ...(manager.squad.usedChips || { triple_captain: false, bench_boost: false, wildcard: false }),
      ...usedChips,
    };
  }

  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save(`Admin adjusted manager ${manager.managerName} (${manager.teamName})`);
  scheduleAutoSyncToGitHub(`Admin adjusted manager ${manager.managerName}`, true);

  res.json({ success: true, manager });
});

// 11m. Developer Admin: Remove & Refund Player from Manager Squad
app.post('/api/admin/manager/remove-player', (req: Request, res: Response) => {
  const { managerId, playerId, refund = true } = req.body;
  if (!managerId || !playerId) return res.status(400).json({ error: 'managerId and playerId are required' });

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) return res.status(404).json({ error: 'Manager not found' });

  const p = data.players?.[playerId];
  const existingIndex = (manager.squad.players || []).findIndex((sp: any) => sp.playerId === playerId);
  if (existingIndex === -1) return res.status(404).json({ error: 'Player not in manager squad' });

  if (refund && p) {
    const cost = p.cost || 0;
    manager.squad.bank = Math.round(((manager.squad.bank || 0) + cost) * 10) / 10;
  }

  manager.squad.players.splice(existingIndex, 1);

  // Re-sanitize captaincy
  const starters = manager.squad.players.filter((sp: any) => sp.isStarter);
  let cap = starters.find((sp: any) => sp.isCaptain);
  let vc = starters.find((sp: any) => sp.isViceCaptain && sp !== cap);
  if (!cap && starters.length > 0) {
    starters[0].isCaptain = true;
    starters[0].isViceCaptain = false;
    cap = starters[0];
  }
  if (!vc && starters.length > 1) {
    const next = starters.find((sp: any) => sp !== cap);
    if (next) next.isViceCaptain = true;
  }

  // Re-index bench orders
  let benchIndex = 1;
  manager.squad.players.forEach((sp: any) => {
    if (!sp.isStarter) {
      sp.benchOrder = benchIndex++;
    } else {
      sp.benchOrder = 0;
    }
  });

  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save(`Admin removed player ${p?.webName || playerId} from manager ${manager.managerName}`);
  scheduleAutoSyncToGitHub(`Admin removed player ${p?.webName || playerId} from ${manager.managerName}`, true);

  res.json({ success: true, manager });
});

// 11n. Developer Admin: Add Player to Manager Squad
app.post('/api/admin/manager/add-player', (req: Request, res: Response) => {
  const { managerId, playerId, deductCost = true, isStarter } = req.body;
  if (!managerId || !playerId) return res.status(400).json({ error: 'managerId and playerId are required' });

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) return res.status(404).json({ error: 'Manager not found' });

  const p = data.players?.[playerId];
  if (!p) return res.status(404).json({ error: 'Player not found in database' });

  if ((manager.squad.players || []).some((sp: any) => sp.playerId === playerId)) {
    return res.status(400).json({ error: 'Player is already in this manager squad' });
  }

  if (deductCost) {
    const cost = p.cost || 0;
    manager.squad.bank = Math.round(((manager.squad.bank || 0) - cost) * 10) / 10;
  }

  const startersCount = (manager.squad.players || []).filter((sp: any) => sp.isStarter).length;
  const starterFlag = typeof isStarter === 'boolean' ? isStarter : startersCount < 6;

  const benchOrders = (manager.squad.players || []).filter((sp: any) => !sp.isStarter).map((sp: any) => sp.benchOrder || 0);
  const nextBenchOrder = starterFlag ? 0 : (benchOrders.length > 0 ? Math.max(...benchOrders) + 1 : 1);

  manager.squad.players.push({
    playerId,
    isStarter: starterFlag,
    isCaptain: false,
    isViceCaptain: false,
    benchOrder: nextBenchOrder,
  });

  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save(`Admin added player ${p.webName} to manager ${manager.managerName}`);
  scheduleAutoSyncToGitHub(`Admin added player ${p.webName} to ${manager.managerName}`, true);

  res.json({ success: true, manager });
});

// 11o. Developer Admin: Swap / Transfer Player in Manager Squad
app.post('/api/admin/manager/swap-player', (req: Request, res: Response) => {
  const { managerId, outPlayerId, inPlayerId, adjustBank = true } = req.body;
  if (!managerId || !outPlayerId || !inPlayerId) {
    return res.status(400).json({ error: 'managerId, outPlayerId, and inPlayerId are required' });
  }

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) return res.status(404).json({ error: 'Manager not found' });

  const outP = data.players?.[outPlayerId];
  const inP = data.players?.[inPlayerId];
  if (!inP) return res.status(404).json({ error: 'Replacement player not found' });

  const existingIdx = (manager.squad.players || []).findIndex((sp: any) => sp.playerId === outPlayerId);
  if (existingIdx === -1) return res.status(404).json({ error: 'Out player not found in squad' });

  if (adjustBank) {
    const outCost = outP?.cost || 0;
    const inCost = inP.cost || 0;
    const diff = outCost - inCost;
    manager.squad.bank = Math.round(((manager.squad.bank || 0) + diff) * 10) / 10;
  }

  manager.squad.players[existingIdx].playerId = inPlayerId;

  updateManagerTransferAccounting(manager, data);
  recalculateAllManagersLeaguePoints(data);
  db.save(`Admin swapped player ${outP?.webName || outPlayerId} for ${inP.webName} in manager ${manager.managerName}`);
  scheduleAutoSyncToGitHub(`Admin swapped player for ${manager.managerName}`, true);

  res.json({ success: true, manager });
});

// 11p. Developer Admin: Toggle Player Role (Starter/Bench, Captain, Vice-Captain)
app.post('/api/admin/manager/toggle-role', (req: Request, res: Response) => {
  const { managerId, playerId, role } = req.body;
  if (!managerId || !playerId || !role) {
    return res.status(400).json({ error: 'managerId, playerId, and role are required' });
  }

  const data = db.getData();
  const manager = data.managers?.[managerId];
  if (!manager || !manager.squad) return res.status(404).json({ error: 'Manager not found' });

  const target = (manager.squad.players || []).find((sp: any) => sp.playerId === playerId);
  if (!target) return res.status(404).json({ error: 'Player not found in squad' });

  if (role === 'captain') {
    manager.squad.players.forEach((sp: any) => { sp.isCaptain = false; });
    target.isCaptain = true;
    target.isViceCaptain = false;
    target.isStarter = true;
    target.benchOrder = 0;
  } else if (role === 'viceCaptain') {
    manager.squad.players.forEach((sp: any) => { sp.isViceCaptain = false; });
    target.isViceCaptain = true;
    target.isCaptain = false;
    target.isStarter = true;
    target.benchOrder = 0;
  } else if (role === 'starter') {
    target.isStarter = true;
    target.benchOrder = 0;
  } else if (role === 'bench') {
    target.isStarter = false;
    target.isCaptain = false;
    target.isViceCaptain = false;
    const benchOrders = manager.squad.players.filter((sp: any) => !sp.isStarter && sp !== target).map((sp: any) => sp.benchOrder || 0);
    target.benchOrder = benchOrders.length > 0 ? Math.max(...benchOrders) + 1 : 1;
  }

  recalculateAllManagersLeaguePoints(data);
  db.save(`Admin toggled role ${role} for player ${playerId} in manager ${manager.managerName}`);

  res.json({ success: true, manager });
});

// 12. Create / Join / Delete Mini-League
app.post('/api/league/create', (req: Request, res: Response) => {
  const { name, managerId } = req.body;
  const data = db.getData();

  const user = data.users?.[managerId];
  if (user && !isUserAdmin(user.username) && !user.isApproved) {
    return res.status(403).json({ error: 'Your account is pending approval by administrators.' });
  }

  const manager = data.managers[managerId];

  if (!manager) return res.status(404).json({ error: 'Manager not found' });

  const code = 'KCL-' + Math.random().toString(36).substring(2, 7).toUpperCase();
  const currentPts = typeof manager.totalPoints === 'number' ? manager.totalPoints : 0;
  const currentGwPts = typeof manager.gwPoints === 'number' ? manager.gwPoints : 0;

  const newLeague = {
    id: 'league_' + Date.now(),
    name,
    code,
    isGlobal: false,
    members: [
      {
        id: manager.id,
        managerName: manager.managerName,
        teamName: manager.teamName,
        totalPoints: currentPts,
        gwPoints: currentGwPts,
        rank: 1,
        previousRank: 1,
      },
    ],
  };

  data.leagues.push(newLeague);
  db.save();

  res.json({ success: true, league: newLeague });
});

app.post('/api/league/join', (req: Request, res: Response) => {
  const { code, managerId } = req.body;
  const data = db.getData();

  const user = data.users?.[managerId];
  if (user && !isUserAdmin(user.username) && !user.isApproved) {
    return res.status(403).json({ error: 'Your account is pending approval by administrators.' });
  }

  const manager = data.managers[managerId];

  if (!manager) return res.status(404).json({ error: 'Manager not found' });

  const league = data.leagues.find((l) => l.code.toUpperCase() === code.trim().toUpperCase());
  if (!league) return res.status(404).json({ error: 'League code not found' });

  if (!league.members.some((m) => m.id === manager.id)) {
    const currentPts = typeof manager.totalPoints === 'number' ? manager.totalPoints : 0;
    const currentGwPts = typeof manager.gwPoints === 'number' ? manager.gwPoints : 0;

    league.members.push({
      id: manager.id,
      managerName: manager.managerName,
      teamName: manager.teamName,
      totalPoints: currentPts,
      gwPoints: currentGwPts,
      rank: league.members.length + 1,
      previousRank: league.members.length + 1,
    });

    // Re-rank members by score
    league.members.sort((a, b) => b.totalPoints - a.totalPoints);
    league.members.forEach((m, idx) => {
      m.previousRank = m.rank;
      m.rank = idx + 1;
    });

    db.save();
  }

  res.json({ success: true, league });
});

app.post('/api/league/delete', (req: Request, res: Response) => {
  const { leagueId } = req.body;
  const data = db.getData();
  const idx = data.leagues.findIndex((l) => l.id === leagueId);
  if (idx === -1) return res.status(404).json({ error: 'League not found' });

  data.leagues.splice(idx, 1);
  db.save();
  res.json({ success: true, leagues: data.leagues });
});

// --- Deadline Management ---

// Get current deadline
app.get('/api/deadline', (req: Request, res: Response) => {
  const data = db.getData();
  res.json({ deadline: data.deadline || null });
});

// Set deadline
app.post('/api/admin/deadline', (req: Request, res: Response) => {
  const { gameweek, deadlineTime } = req.body;
  if (!gameweek || !deadlineTime) {
    return res.status(400).json({ error: 'gameweek and deadlineTime are required' });
  }
  const data = db.getData();
  data.deadline = { gameweek, deadlineTime };
  db.save();
  res.json({ success: true, deadline: data.deadline });
});

// Clear deadline
app.post('/api/admin/deadline/clear', (req: Request, res: Response) => {
  const data = db.getData();
  data.deadline = null;
  db.save();
  res.json({ success: true, deadline: null });
});

// Update lineup visibility mode (Task 3)
app.post('/api/admin/lineup-visibility', (req: Request, res: Response) => {
  const { mode } = req.body;
  if (!['auto', 'always_show', 'always_hide'].includes(mode)) {
    return res.status(400).json({ error: 'Invalid mode. Must be auto, always_show, or always_hide.' });
  }

  const data = db.getData();
  data.lineupVisibility = mode;
  db.save();

  res.json({
    success: true,
    lineupVisibility: mode,
    isLineupsVisible: isLineupsVisibleForPublic(data),
  });
});

// --- Batch Match Events (for Match-Day Admin module) ---

app.post('/api/admin/match-events', (req: Request, res: Response) => {
  const {
    fixtureId,
    homeScore,
    awayScore,
    goalScorers,
    mvpPlayerIds,
    playerMinutes,
    yellowCards,
    redCards,
    penaltiesSaved,
    penaltiesMissed,
    playerAssists,
    playerSaves,
    venue,
  } = req.body;

  const data = db.getData();
  const fixture = data.fixtures.find((f: Fixture) => f.id === fixtureId);
  if (!fixture) return res.status(404).json({ error: 'Fixture not found' });

  // Update fixture
  fixture.homeScore = homeScore;
  fixture.awayScore = awayScore;
  fixture.isFinished = true;
  fixture.isLive = false;
  fixture.venue = venue || 'parki';
  fixture.goalScorers = goalScorers || [];
  fixture.mvpPlayerIds = mvpPlayerIds || [];
  fixture.mvpBonus = req.body.mvpBonus || {};
  fixture.playerMinutes = playerMinutes || {};
  fixture.yellowCards = yellowCards || [];
  fixture.redCards = redCards || [];
  fixture.penaltiesSaved = penaltiesSaved || {};
  fixture.penaltiesMissed = penaltiesMissed || {};
  fixture.playerAssists = playerAssists || {};
  fixture.playerSaves = playerSaves || {};
  fixture.completedAt = new Date().toISOString();

  applyFixtureEventsToPlayers(fixture, data, req.body);
  recalculateAllManagersLeaguePoints(data);
  db.save(`Match stats saved for ${fixture.homeClubId} vs ${fixture.awayClubId}`);
  res.json({ success: true, fixture, players: data.players });
});

// ============================================================================
// 11/5 CLASS PLATFORM — FULL CMS, AUTH, ADMIN & STUDENT INTERACTION ENDPOINTS
// ============================================================================

let lastConfiguredVapidPublicKey = '';

export function initPlatformCMS(data: DatabaseSchema): PlatformCMSData {
  if (!data.platform) {
    const initialResources: PlatformResource[] = [
      {
        id: 'res_initial_romantizmi',
        title: 'ქართული რომანტიზმის სრული კონსპექტი (ჭავჭავაძე, ორბელიანი, ბარათაშვილი)',
        description: 'შემაჯამებლისთვის მოსამზადებელი მოკლე კონსპექტი: მთავარი სიმბოლოები, პარალელები და საზეპირო ციტატები.',
        content: '1. ალექსანდრე ჭავჭავაძე — „გოგჩა“ (წარმავლობის მოტივი, ტბისა და ნანგრევების კონტრასტი).\n2. გრიგოლ ორბელიანი — „საღამო გამოსალმებისა“ და „თამარ მეფის სახე ბეთანიის ეკლესიაში“.\n3. ნიკოლოზ ბარათაშვილი — რომანტიკული სწრაფვა და მსოფლიო სევდა.',
        resourceType: 'კონსპექტი',
        subject: 'ქართული',
        targetType: 'event',
        targetId: 'ev-geo-oct15',
        targetTitle: 'ქართული — ქვიზი (რომანტიზმი)',
        authorId: 'user_admin_115',
        authorName: '11/5 ადმინი',
        authorUsername: 'admin',
        status: 'approved',
        createdAt: new Date().toISOString(),
        approvedBy: 'admin',
        upvotes: 14,
        upvotedBy: [],
      },
      {
        id: 'res_initial_math_trig',
        title: 'ტრიგონომეტრიული ფორმულების კრებული და ნიმუში ამოცანები',
        description: 'დაყვანის ფორმულები, ორმაგი კუთხის იგივეობები და განტოლებების ამოხსნის სქემა.',
        content: 'sin²x + cos²x = 1\nsin(2x) = 2sin(x)cos(x)\ncos(2x) = cos²x - sin²x\n1 + tan²x = 1/cos²x',
        resourceType: 'კონსპექტი',
        subject: 'მათემატიკა',
        targetType: 'event',
        targetId: 'ev-math-oct22',
        targetTitle: 'მათემატიკის შემაჯამებელი №1',
        authorId: 'user_admin_115',
        authorName: '11/5 ადმინი',
        authorUsername: 'admin',
        status: 'approved',
        createdAt: new Date().toISOString(),
        approvedBy: 'admin',
        upvotes: 19,
        upvotedBy: [],
      },
    ];

    const initialArchivePacks: ArchiveStudyPack[] = [
      {
        id: 'arch_geo_romantizmi_quiz',
        title: 'ქართული რომანტიზმი — ინტერაქტიული ქვიზი, AI ღია კითხვები, პოდკასტი & ვიდეო',
        subject: 'ქართული',
        teacher: 'ნინო ჩხაიძე',
        date: '2026-10-15',
        description: 'სრული მოსამზადებელი მოდული 6 საკვანძო ლექსით, 30+ ტესტური და ღია კითხვით, NotebookLM-ის აუდიო პოდკასტებით, ვიდეო მიმოხილვითა და ფლეშ-ბარათებით.',
        badge: 'ინტერაქტიული მოდული',
        isBuiltInGeorgianQuiz: true,
        keyTopics: [
          'ედემი (ხალხური)',
          'ვისაც გსურთ (ალ. ჭავჭავაძე)',
          'ვაჰ, დრონი, დრონი (ალ. ჭავჭავაძე)',
          'გოგჩა (ალ. ჭავჭავაძე)',
          'საღამო გამოსალმებისა (გრ. ორბელიანი)',
          'თამარ მეფის სახე ბეთანიის ეკლესიაში (გრ. ორბელიანი)',
        ],
        createdBy: 'admin',
        createdAt: new Date().toISOString(),
      },
    ];

    data.platform = {
      updatedAt: Date.now(),
      announcement: {
        text: '',
        active: false,
        type: 'info',
        updatedAt: new Date().toISOString(),
      },
      calendarEvents: JSON.parse(JSON.stringify(INITIAL_CALENDAR_EVENTS)),
      homeworks: JSON.parse(JSON.stringify(INITIAL_HOMEWORKS)),
      timetable: JSON.parse(JSON.stringify(CLASS_TIMETABLE)),
      opportunities: JSON.parse(JSON.stringify(INITIAL_OPPORTUNITIES)),
      opportunityQuestions: [],
      ideas: JSON.parse(JSON.stringify(INITIAL_IDEAS)),
      clubs: JSON.parse(JSON.stringify(INITIAL_GREEN_LIGHT_CLUBS)),
      studyPods: JSON.parse(JSON.stringify(INITIAL_STUDY_PODS)),
      resources: initialResources,
      comments: [
        {
          id: 'cmt_welcome_1',
          targetType: 'event',
          targetId: 'ev-math-oct22',
          authorId: 'user_admin_115',
          authorName: '11/5 ადმინი',
          authorUsername: 'admin',
          isAdmin: true,
          content: 'ამ შემაჯამებელზე ძირითადი აქცენტი იქნება ტრიგონომეტრიულ განტოლებებსა და დაყვანის ფორმულებზე. ზემოთ მიმაგრებულია ფორმულების კონსპექტი!',
          createdAt: new Date().toISOString(),
          isPinned: true,
        },
      ],
      archivePacks: initialArchivePacks,
      completedHomeworksByUser: {},
    };
    db.saveSilent();
  }

  const p = data.platform;
  if (!Array.isArray(p.calendarEvents)) p.calendarEvents = JSON.parse(JSON.stringify(INITIAL_CALENDAR_EVENTS));
  if (!Array.isArray(p.homeworks)) p.homeworks = JSON.parse(JSON.stringify(INITIAL_HOMEWORKS));
  if (!Array.isArray(p.timetable)) p.timetable = JSON.parse(JSON.stringify(CLASS_TIMETABLE));
  if (!Array.isArray(p.opportunities)) p.opportunities = JSON.parse(JSON.stringify(INITIAL_OPPORTUNITIES));
  if (!Array.isArray(p.opportunityQuestions)) p.opportunityQuestions = [];
  if (!Array.isArray(p.ideas)) p.ideas = JSON.parse(JSON.stringify(INITIAL_IDEAS));
  if (!Array.isArray(p.clubs)) p.clubs = JSON.parse(JSON.stringify(INITIAL_GREEN_LIGHT_CLUBS));
  if (!Array.isArray(p.studyPods)) p.studyPods = JSON.parse(JSON.stringify(INITIAL_STUDY_PODS));
  if (!Array.isArray(p.resources)) {
    p.resources = [];
  } else {
    // Strip redundant legacy attachmentDataUrl copies when attachments array already carries att[0]
    for (const r of p.resources) {
      if (
        Array.isArray(r.attachments) &&
        r.attachments.length > 0 &&
        r.attachmentDataUrl &&
        r.attachmentDataUrl === r.attachments[0]?.dataUrl
      ) {
        delete r.attachmentDataUrl;
      }
    }
  }
  if (!Array.isArray(p.comments)) p.comments = [];
  if (!Array.isArray(p.archivePacks) || p.archivePacks.length === 0) {
    p.archivePacks = [
      {
        id: 'arch_geo_romantizmi_quiz',
        title: 'ქართული რომანტიზმი — ინტერაქტიული ქვიზი, AI ღია კითხვები, პოდკასტი & ვიდეო',
        subject: 'ქართული',
        teacher: 'ნინო ჩხაიძე',
        date: '2026-10-15',
        description: 'სრული მოსამზადებელი მოდული 6 საკვანძო ლექსით, 30+ ტესტური და ღია კითხვით, NotebookLM-ის აუდიო პოდკასტებით, ვიდეო მიმოხილვითა და ფლეშ-ბარათებით.',
        badge: 'ინტერაქტიული მოდული',
        isBuiltInGeorgianQuiz: true,
        keyTopics: [
          'ედემი (ხალხური)',
          'ვისაც გსურთ (ალ. ჭავჭავაძე)',
          'ვაჰ, დრონი, დრონი (ალ. ჭავჭავაძე)',
          'გოგჩა (ალ. ჭავჭავაძე)',
          'საღამო გამოსალმებისა (გრ. ორბელიანი)',
          'თამარ მეფის სახე ბეთანიის ეკლესიაში (გრ. ორბელიანი)',
        ],
        createdBy: 'admin',
        createdAt: new Date().toISOString(),
      },
    ];
  }

  // Strictly isolate 11/5 Class Platform accounts from KCL fantasy users
  if (!p.users || typeof p.users !== 'object') {
    p.users = {};
  }

  // Permanently purge deleted admin account @dgi
  for (const [uid, acc] of Object.entries(p.users)) {
    if (uid === 'user_1794331064867_659' || (acc?.username && acc.username.trim().toLowerCase() === 'dgi')) {
      delete p.users[uid];
    }
  }

  // Rename @ikakabadze989@gmail.com -> @iraklius (and normalize author references)
  const hasIrakliusAlready = Object.values(p.users).some(
    (u) => u?.username && u.username.trim().toLowerCase() === 'iraklius'
  );
  if (!hasIrakliusAlready) {
    const oldAcc = Object.values(p.users).find(
      (u) => u?.username && u.username.trim().toLowerCase() === 'ikakabadze989@gmail.com'
    );
    if (oldAcc) {
      oldAcc.username = 'iraklius';
    }
  }
  const normalizeOldIka = (val?: string) =>
    val && val.trim().toLowerCase() === 'ikakabadze989@gmail.com';
  for (const r of p.resources) {
    if (normalizeOldIka(r.authorUsername)) r.authorUsername = 'iraklius';
    if (normalizeOldIka(r.approvedBy)) r.approvedBy = 'iraklius';
    if (normalizeOldIka(r.authorName)) r.authorName = 'Irakli Kakabadze';
  }
  for (const hw of p.homeworks as any[]) {
    if (normalizeOldIka(hw?.authorUsername)) hw.authorUsername = 'iraklius';
    if (normalizeOldIka(hw?.authorName)) hw.authorName = 'Irakli Kakabadze';
  }
  for (const c of p.comments) {
    if (normalizeOldIka(c.authorUsername)) c.authorUsername = 'iraklius';
    if (normalizeOldIka(c.authorName)) c.authorName = 'Irakli Kakabadze';
  }
  if (Array.isArray(p.pushSubscriptions)) {
    for (const s of p.pushSubscriptions) {
      if (normalizeOldIka(s.username)) s.username = 'iraklius';
    }
  }

  // Ensure VAPID keys & pushSubscriptions exist for Web Push Notifications (configure once per keypair)
  if (!p.vapidKeys || !p.vapidKeys.publicKey || !p.vapidKeys.privateKey) {
    const generated = webpush.generateVAPIDKeys();
    p.vapidKeys = {
      publicKey: process.env.VAPID_PUBLIC_KEY || generated.publicKey,
      privateKey: process.env.VAPID_PRIVATE_KEY || generated.privateKey,
    };
  }
  if (lastConfiguredVapidPublicKey !== p.vapidKeys.publicKey) {
    try {
      webpush.setVapidDetails(
        'mailto:admin@komarovi115.ge',
        p.vapidKeys.publicKey,
        p.vapidKeys.privateKey
      );
      lastConfiguredVapidPublicKey = p.vapidKeys.publicKey;
    } catch (e) {
      console.warn('[WebPush] Failed to configure VAPID details:', e);
    }
  }

  if (!Array.isArray(p.pushSubscriptions)) {
    p.pushSubscriptions = [];
  }

  // Ensure primary 11/5 Platform admin (@theiulius) exists in 11/5 accounts
  if (!Object.values(p.users).some((u) => u.username.toLowerCase() === 'theiulius')) {
    const kclIlia = Object.values(data.users || {}).find(
      (u) => u.username.toLowerCase() === 'theiulius'
    );
    const passHash = kclIlia?.passwordHash || hashPassword('admin115').hash;
    const salt = kclIlia?.salt || hashPassword('admin115').salt;
    const id = 'user_theiulius_115';
    p.users[id] = {
      id,
      username: 'theiulius',
      fullName: 'Ilia Shinjiashvili',
      passwordHash: passHash,
      salt: salt,
      role: 'admin',
      isAdmin: true,
      token: kclIlia?.token,
      tokens: kclIlia?.token ? [kclIlia.token] : [],
      createdAt: kclIlia?.createdAt || new Date().toISOString(),
    };
  }

  // Ensure background physics settings exist
  if (!p.backgroundPhysics) {
    p.backgroundPhysics = {
      stiffness: 520,
      damping: 15,
      mass: 0.08,
      adaptiveFastScroll: true,
      parallaxDeep: 0.20,
      parallaxMid: 0.32,
      parallaxNear: 0.45,
    };
  }

  return p;
}

function resolvePlatformRoles(u: Pick<PlatformUserAccount, 'username' | 'role' | 'isAdmin' | 'isModerator'>): {
  isAdmin: boolean;
  isModerator: boolean;
  canModerate: boolean;
  role: 'admin' | 'moderator' | 'user';
} {
  const uname = (u.username || '').toLowerCase();
  const isAdmin = Boolean(u.isAdmin) || u.role === 'admin' || uname === 'theiulius' || uname === 'admin';
  const isModerator = !isAdmin && (Boolean(u.isModerator) || u.role === 'moderator');
  const canModerate = isAdmin || isModerator;
  const role: 'admin' | 'moderator' | 'user' = isAdmin ? 'admin' : isModerator ? 'moderator' : 'user';
  return { isAdmin, isModerator, canModerate, role };
}

function addPlatformUserToken(user: PlatformUserAccount, token: string): void {
  const existing = Array.isArray(user.tokens) ? user.tokens.filter(Boolean) : [];
  if (user.token && !existing.includes(user.token)) {
    existing.push(user.token);
  }
  const deduped = existing.filter((t) => t !== token);
  deduped.push(token);
  user.tokens = deduped.slice(-10);
  user.token = token;
}

function getPlatformAuthUser(req: Request): {
  user: PlatformUserAccount;
  isAdmin: boolean;
  isModerator: boolean;
  canModerate: boolean;
  role: 'admin' | 'moderator' | 'user';
} | null {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.substring(7).trim()
    : (req.body?.token || req.query?.token || '');
  if (!token) return null;

  const data = db.getData();
  const p = initPlatformCMS(data);
  if (!p.users) p.users = {};

  // 1. Search in strictly isolated 11/5 platform accounts (supports multiple concurrent device sessions)
  let user = Object.values(p.users).find(
    (u) => u.token === token || (Array.isArray(u.tokens) && u.tokens.includes(token))
  );

  // 2. Seamless session bridge: if @theiulius has an existing active login token, preserve their admin session
  if (!user && data.users) {
    const kclUser = Object.values(data.users).find(
      (u) => u.token === token && u.username.toLowerCase() === 'theiulius'
    );
    if (kclUser) {
      const ilia = Object.values(p.users).find((u) => u.username.toLowerCase() === 'theiulius');
      if (ilia) {
        addPlatformUserToken(ilia, token);
        user = ilia;
      }
    }
  }

  if (!user) return null;

  const roles = resolvePlatformRoles(user);
  return { user, ...roles };
}

function savePlatformCMS(data: DatabaseSchema, reason: string) {
  if (data.platform) {
    data.platform.updatedAt = Date.now();
  }
  db.save(reason);
  scheduleAutoSyncToGitHub(reason);
}

function parseDataUrlMime(dataUrl?: string): string | undefined {
  if (!dataUrl || !dataUrl.startsWith('data:')) return undefined;
  const semiOrComma = dataUrl.search(/[;,]/);
  if (semiOrComma <= 5) return undefined;
  return dataUrl.slice(5, semiOrComma) || undefined;
}

function buildAttachmentUrl(
  resourceId: string,
  index: number,
  att?: { name?: string; size?: number }
): string {
  const versionTag = att?.size
    ? String(att.size)
    : encodeURIComponent((att?.name || '').slice(0, 24));
  return `/api/platform/resources/${encodeURIComponent(resourceId)}/attachment/${index}${
    versionTag ? `?v=${versionTag}` : ''
  }`;
}

const ATTACHMENTS_DIR = path.join(
  process.env.DATA_DIR || path.join(process.cwd(), 'data'),
  'attachments'
);

interface StoredAttachmentItem {
  name: string;
  dataUrl: string;
  size?: number;
  mimeType?: string;
}

interface StoredAttachmentBlob {
  attachments?: StoredAttachmentItem[];
  attachmentDataUrl?: string;
  attachmentName?: string;
}

const ATTACHMENT_LRU = new Map<string, StoredAttachmentBlob>();
const MAX_LRU_RESOURCES = 6;

function safeAttachmentId(resId: string): string {
  return String(resId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getCachedBlob(resId: string): StoredAttachmentBlob | undefined {
  const hit = ATTACHMENT_LRU.get(resId);
  if (!hit) return undefined;
  ATTACHMENT_LRU.delete(resId);
  ATTACHMENT_LRU.set(resId, hit);
  return hit;
}

function setCachedBlob(resId: string, blob: StoredAttachmentBlob): void {
  if (ATTACHMENT_LRU.has(resId)) ATTACHMENT_LRU.delete(resId);
  ATTACHMENT_LRU.set(resId, blob);
  while (ATTACHMENT_LRU.size > MAX_LRU_RESOURCES) {
    const oldestKey = ATTACHMENT_LRU.keys().next().value;
    if (!oldestKey) break;
    ATTACHMENT_LRU.delete(oldestKey);
  }
}

async function writeAttachmentBlobLocal(resId: string, blob: StoredAttachmentBlob): Promise<void> {
  setCachedBlob(resId, blob);
  try {
    await fs.promises.mkdir(ATTACHMENTS_DIR, { recursive: true });
    const filePath = path.join(ATTACHMENTS_DIR, `${safeAttachmentId(resId)}.json`);
    const tmpPath = filePath + '.tmp';
    await fs.promises.writeFile(tmpPath, JSON.stringify(blob), 'utf-8');
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    console.warn(`[Attachments] Failed to write local blob ${resId}:`, err);
  }
}

async function uploadAttachmentBlobToGitHub(resId: string, blob: StoredAttachmentBlob): Promise<boolean> {
  const token = runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
  if (!token) return false;
  const owner = process.env.GITHUB_OWNER || 'TheIulius';
  const repo = process.env.GITHUB_REPO || '11_5Class_Direction';
  const branch = process.env.GITHUB_BRANCH || 'data';
  const relPath = `data/attachments/${safeAttachmentId(resId)}.json`;

  try {
    let sha: string | undefined;
    const checkRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${relPath}?ref=${branch}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': '11-5-Class-Direction-App',
        },
      }
    );
    if (checkRes.ok) {
      const checkJson: any = await checkRes.json().catch(() => ({}));
      sha = checkJson?.sha;
    }

    const base64Content = Buffer.from(JSON.stringify(blob), 'utf-8').toString('base64');
    const putRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${relPath}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': '11-5-Class-Direction-App',
      },
      body: JSON.stringify({
        message: `Store attachment blob ${safeAttachmentId(resId)} [skip ci]`,
        content: base64Content,
        sha,
        branch,
      }),
    });
    if (!putRes.ok) {
      const errJson: any = await putRes.json().catch(() => ({}));
      console.warn(`[Attachments] GitHub upload failed for ${resId}:`, errJson?.message || putRes.status);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[Attachments] GitHub upload exception for ${resId}:`, err);
    return false;
  }
}

async function deleteAttachmentBlob(resId: string): Promise<void> {
  ATTACHMENT_LRU.delete(resId);
  try {
    const filePath = path.join(ATTACHMENTS_DIR, `${safeAttachmentId(resId)}.json`);
    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath).catch(() => {});
    }
  } catch {}

  const token = runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();
  if (!token) return;
  const owner = process.env.GITHUB_OWNER || 'TheIulius';
  const repo = process.env.GITHUB_REPO || '11_5Class_Direction';
  const branch = process.env.GITHUB_BRANCH || 'data';
  const relPath = `data/attachments/${safeAttachmentId(resId)}.json`;
  try {
    const checkRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${relPath}?ref=${branch}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': '11-5-Class-Direction-App',
        },
      }
    );
    if (!checkRes.ok) return;
    const checkJson: any = await checkRes.json().catch(() => ({}));
    if (!checkJson?.sha) return;
    await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${relPath}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': '11-5-Class-Direction-App',
      },
      body: JSON.stringify({
        message: `Delete attachment blob ${safeAttachmentId(resId)} [skip ci]`,
        sha: checkJson.sha,
        branch,
      }),
    }).catch(() => {});
  } catch {}
}

async function loadResourceAttachmentBlob(resId: string): Promise<StoredAttachmentBlob | null> {
  const cached = getCachedBlob(resId);
  if (cached) return cached;

  const filePath = path.join(ATTACHMENTS_DIR, `${safeAttachmentId(resId)}.json`);
  try {
    if (fs.existsSync(filePath)) {
      const raw = await fs.promises.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw) as StoredAttachmentBlob;
      setCachedBlob(resId, parsed);
      return parsed;
    }
  } catch {}

  // Fallback to inline data inside db.data if still present
  const data = db.getData();
  const inlineRes = data.platform?.resources?.find((r) => r.id === resId);
  if (inlineRes) {
    const hasInlineAtts =
      Array.isArray(inlineRes.attachments) &&
      inlineRes.attachments.some((a) => typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:'));
    if (hasInlineAtts || (inlineRes.attachmentDataUrl && inlineRes.attachmentDataUrl.startsWith('data:'))) {
      return {
        attachments: hasInlineAtts ? (inlineRes.attachments as StoredAttachmentItem[]) : undefined,
        attachmentDataUrl: inlineRes.attachmentDataUrl,
        attachmentName: inlineRes.attachmentName,
      };
    }
  }

  // Fallback to GitHub data branch
  const owner = process.env.GITHUB_OWNER || 'TheIulius';
  const repo = process.env.GITHUB_REPO || '11_5Class_Direction';
  const branch = process.env.GITHUB_BRANCH || 'data';
  const relPath = `data/attachments/${safeAttachmentId(resId)}.json`;
  const token = runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken();

  try {
    const rawRes = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${relPath}`, {
      headers: { 'User-Agent': '11-5-Class-Direction-App' },
    });
    if (rawRes.ok) {
      const parsed = (await rawRes.json()) as StoredAttachmentBlob;
      void writeAttachmentBlobLocal(resId, parsed);
      return parsed;
    }
  } catch {}

  if (token) {
    try {
      const apiRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/contents/${relPath}?ref=${branch}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3.raw',
            'User-Agent': '11-5-Class-Direction-App',
          },
        }
      );
      if (apiRes.ok) {
        const parsed = (await apiRes.json()) as StoredAttachmentBlob;
        void writeAttachmentBlobLocal(resId, parsed);
        return parsed;
      }
    } catch {}
  }

  return null;
}

function stripInlineResourceData(r: PlatformResource): void {
  if (Array.isArray(r.attachments)) {
    r.attachments = r.attachments.map((att) => ({
      name: att.name,
      size: att.size,
      mimeType: att.mimeType || parseDataUrlMime(att.dataUrl),
    })) as any;
  }
  if (r.attachmentDataUrl && r.attachmentDataUrl.startsWith('data:')) {
    delete r.attachmentDataUrl;
  }
}

async function migrateLegacyInlineAttachmentsInBackground(): Promise<void> {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const hasToken = Boolean(runtimeGithubToken || process.env.GITHUB_TOKEN || loadStoredGithubToken());

  const targets = p.resources.filter(
    (r) =>
      (Array.isArray(r.attachments) &&
        r.attachments.some((a) => typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:'))) ||
      (typeof r.attachmentDataUrl === 'string' && r.attachmentDataUrl.startsWith('data:'))
  );

  if (targets.length === 0) return;
  console.log(`[Attachments] Migrating ${targets.length} legacy inline resource(s) out of db.json...`);

  let offloadedAny = false;
  for (const r of targets) {
    const blob: StoredAttachmentBlob = {
      attachments:
        Array.isArray(r.attachments) && r.attachments.length > 0
          ? (r.attachments.filter((a) => a.dataUrl) as StoredAttachmentItem[])
          : undefined,
      attachmentDataUrl: r.attachmentDataUrl,
      attachmentName: r.attachmentName,
    };
    await writeAttachmentBlobLocal(r.id, blob);
    if (hasToken) {
      const ok = await uploadAttachmentBlobToGitHub(r.id, blob);
      if (!ok) {
        console.warn(`[Attachments] Skipping strip for ${r.id} until GitHub blob upload succeeds.`);
        continue;
      }
    }
    stripInlineResourceData(r);
    offloadedAny = true;
  }

  if (offloadedAny) {
    savePlatformCMS(data, 'Offloaded legacy resource attachments out of db.json');
    console.log('[Attachments] Legacy inline attachments offloaded successfully.');
  }
}

function serializeResourceForClient(r: PlatformResource): PlatformResource {
  const rawAtts = Array.isArray(r.attachments) ? r.attachments : undefined;
  const serializedAtts = rawAtts?.map((att, idx) => {
    const needsProxyUrl = !att.dataUrl || att.dataUrl.startsWith('data:');
    return {
      ...att,
      mimeType: att.mimeType || parseDataUrlMime(att.dataUrl),
      dataUrl: needsProxyUrl ? buildAttachmentUrl(r.id, idx, att) : att.dataUrl,
    };
  });

  const legacyIsInline =
    typeof r.attachmentDataUrl === 'string' && r.attachmentDataUrl.startsWith('data:');
  let serializedLegacyUrl = r.attachmentDataUrl;
  if (serializedAtts && serializedAtts.length > 0) {
    serializedLegacyUrl = serializedAtts[0].dataUrl;
  } else if (legacyIsInline || (!serializedLegacyUrl && r.attachmentName)) {
    serializedLegacyUrl = buildAttachmentUrl(r.id, 0, { name: r.attachmentName });
  }

  return {
    ...r,
    attachments: serializedAtts,
    attachmentDataUrl: serializedLegacyUrl,
  };
}

async function resolveEditedResourceAttachments(
  existing: PlatformResource,
  bodyAttachments: any[]
): Promise<StoredAttachmentItem[]> {
  const urlPrefix = `/api/platform/resources/${encodeURIComponent(existing.id)}/attachment/`;
  const altPrefix = `/api/platform/resources/${existing.id}/attachment/`;
  let existingBlob: StoredAttachmentBlob | null | undefined;

  const resolved: StoredAttachmentItem[] = [];
  for (const a of bodyAttachments) {
    if (!a || !a.name || !a.dataUrl) continue;
    let resolvedDataUrl = String(a.dataUrl);
    let matchedOriginal: { dataUrl?: string; size?: number; mimeType?: string } | undefined;

    if (resolvedDataUrl.startsWith(urlPrefix) || resolvedDataUrl.startsWith(altPrefix)) {
      const match = resolvedDataUrl.match(/\/attachment\/(\d+)/);
      const origIdx = match ? Number(match[1]) : -1;
      if (existingBlob === undefined) {
        existingBlob = await loadResourceAttachmentBlob(existing.id);
      }
      if (origIdx >= 0 && existingBlob?.attachments?.[origIdx]) {
        matchedOriginal = existingBlob.attachments[origIdx];
      } else if (origIdx >= 0 && Array.isArray(existing.attachments) && existing.attachments[origIdx]) {
        matchedOriginal = existing.attachments[origIdx];
      } else if (origIdx === 0 && (existingBlob?.attachmentDataUrl || existing.attachmentDataUrl)) {
        matchedOriginal = { dataUrl: existingBlob?.attachmentDataUrl || existing.attachmentDataUrl };
      }
      if (matchedOriginal?.dataUrl) {
        resolvedDataUrl = matchedOriginal.dataUrl;
      }
    }

    resolved.push({
      name: String(a.name).trim(),
      dataUrl: resolvedDataUrl,
      size: typeof a.size === 'number' ? a.size : matchedOriginal?.size,
      mimeType: a.mimeType ? String(a.mimeType) : matchedOriginal?.mimeType,
    });
  }
  return resolved;
}

async function sendPlatformPushNotification(
  data: DatabaseSchema,
  options: {
    title: string;
    body: string;
    url?: string;
    tag?: string;
    audience: 'all' | 'moderators' | { userId?: string; username?: string };
  }
): Promise<{ sent: number; failed: number }> {
  const p = initPlatformCMS(data);
  const subs = p.pushSubscriptions || [];
  if (subs.length === 0) return { sent: 0, failed: 0 };

  const targetSubs = subs.filter((sub) => {
    // Resolve latest user role from p.users if userId or username is linked
    let isModOrAdmin = Boolean(sub.canModerate);
    if (p.users) {
      const matchedUser =
        (sub.userId && p.users[sub.userId]) ||
        (sub.username
          ? Object.values(p.users).find(
              (u) => u.username.toLowerCase() === sub.username!.toLowerCase()
            )
          : undefined);
      if (matchedUser) {
        isModOrAdmin = resolvePlatformRoles(matchedUser).canModerate;
      }
    }

    if (options.audience === 'all') return true;
    if (options.audience === 'moderators') return isModOrAdmin;
    if (typeof options.audience === 'object') {
      if (options.audience.userId && sub.userId === options.audience.userId) return true;
      if (
        options.audience.username &&
        sub.username &&
        sub.username.toLowerCase() === options.audience.username.toLowerCase()
      ) {
        return true;
      }
    }
    return false;
  });

  if (targetSubs.length === 0) return { sent: 0, failed: 0 };

  const payloadStr = JSON.stringify({
    title: options.title,
    body: options.body,
    url: options.url || '/',
    tag: options.tag || 'class11-5-' + Date.now(),
  });

  let sent = 0;
  let failed = 0;
  const expiredEndpoints = new Set<string>();

  await Promise.all(
    targetSubs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: sub.keys,
          },
          payloadStr,
          { TTL: 86400 }
        );
        sent += 1;
      } catch (err: any) {
        failed += 1;
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          expiredEndpoints.add(sub.endpoint);
        }
      }
    })
  );

  if (expiredEndpoints.size > 0 && p.pushSubscriptions) {
    p.pushSubscriptions = p.pushSubscriptions.filter((s) => !expiredEndpoints.has(s.endpoint));
    db.saveSilent();
  }

  return { sent, failed };
}

// Web Push Notification Endpoints (VAPID Public Key, Subscribe, Unsubscribe, Test)
app.get('/api/platform/push/vapid-public-key', (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  res.json({ publicKey: p.vapidKeys?.publicKey || '' });
});

function detectDeviceLabel(ua: string): string {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone / iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Windows|Linux/i.test(ua)) return 'PC / Mac';
  return 'Browser';
}

app.post('/api/platform/push/subscribe', (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const auth = getPlatformAuthUser(req);
  const { subscription, isStandalone } = req.body || {};

  if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
    return res.status(400).json({ error: 'არასწორი Push გამოწერის მონაცემები.' });
  }

  if (!Array.isArray(p.pushSubscriptions)) {
    p.pushSubscriptions = [];
  }

  const ua = String(req.headers['user-agent'] || '').slice(0, 180);
  const newEntry: PlatformPushSubscription = {
    endpoint: String(subscription.endpoint),
    keys: {
      p256dh: String(subscription.keys.p256dh),
      auth: String(subscription.keys.auth),
    },
    userId: auth?.user.id,
    username: auth?.user.username,
    role: auth?.role || 'user',
    canModerate: auth?.canModerate || false,
    userAgent: ua,
    isStandalone: Boolean(isStandalone),
    updatedAt: new Date().toISOString(),
  };

  let pwaChanged = false;
  if (auth?.user && isStandalone) {
    const devLabel = detectDeviceLabel(ua);
    if (!auth.user.pwaInstalled || auth.user.pwaDevice !== devLabel) {
      auth.user.pwaInstalled = true;
      auth.user.pwaInstalledAt = auth.user.pwaInstalledAt || new Date().toISOString();
      auth.user.pwaDevice = devLabel;
      pwaChanged = true;
    }
  }

  const existingIdx = p.pushSubscriptions.findIndex((s) => s.endpoint === newEntry.endpoint);
  let subChanged = false;
  if (existingIdx >= 0) {
    const prev = p.pushSubscriptions[existingIdx];
    const isIdentical =
      prev.keys?.p256dh === newEntry.keys.p256dh &&
      prev.keys?.auth === newEntry.keys.auth &&
      (prev.userId || '') === (newEntry.userId || '') &&
      (prev.username || '') === (newEntry.username || '') &&
      (prev.role || 'user') === newEntry.role &&
      Boolean(prev.canModerate) === Boolean(newEntry.canModerate) &&
      Boolean(prev.isStandalone) === Boolean(newEntry.isStandalone);
    if (!isIdentical) {
      p.pushSubscriptions[existingIdx] = newEntry;
      subChanged = true;
    }
  } else {
    p.pushSubscriptions.push(newEntry);
    subChanged = true;
  }

  if (subChanged || pwaChanged) {
    savePlatformCMS(data, `Push subscription registered for @${auth?.user.username || 'guest'}`);
  }
  res.json({
    success: true,
    totalSubscriptions: p.pushSubscriptions.length,
    unchanged: !subChanged && !pwaChanged,
  });
});

app.post('/api/platform/push/client-status', (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const auth = getPlatformAuthUser(req);
  const { isStandalone, endpoint } = req.body || {};

  let shouldSave = false;
  let saveReason = '';

  if (auth?.user && isStandalone) {
    const alreadyRecorded = Boolean(auth.user.pwaInstalled);
    auth.user.pwaInstalled = true;
    auth.user.pwaInstalledAt = auth.user.pwaInstalledAt || new Date().toISOString();
    auth.user.pwaDevice = detectDeviceLabel(String(req.headers['user-agent'] || ''));
    if (!alreadyRecorded) {
      shouldSave = true;
      saveReason = 'PWA Home Screen install recorded for @' + auth.user.username;
    }
  }

  if (auth?.user && endpoint && Array.isArray(p.pushSubscriptions)) {
    const sub = p.pushSubscriptions.find((s) => s.endpoint === endpoint);
    if (sub && (!sub.userId || sub.userId !== auth.user.id || (isStandalone && !sub.isStandalone))) {
      sub.userId = auth.user.id;
      sub.username = auth.user.username;
      sub.role = auth.role;
      sub.canModerate = auth.canModerate;
      if (isStandalone) sub.isStandalone = true;
      sub.updatedAt = new Date().toISOString();
      shouldSave = true;
      saveReason = saveReason || 'Linked push subscription to @' + auth.user.username;
    }
  }

  if (shouldSave) {
    savePlatformCMS(data, saveReason);
  }

  res.json({ success: true });
});

app.post('/api/platform/push/unsubscribe', (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const { endpoint } = req.body || {};
  if (!endpoint) return res.status(400).json({ error: 'Endpoint სავალდებულოა.' });

  if (Array.isArray(p.pushSubscriptions)) {
    p.pushSubscriptions = p.pushSubscriptions.filter((s) => s.endpoint !== endpoint);
    savePlatformCMS(data, 'Push subscription removed');
  }
  res.json({ success: true });
});

app.post('/api/platform/push/test', async (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const auth = getPlatformAuthUser(req);
  const { endpoint, broadcast, title, body } = req.body || {};

  if (broadcast) {
    if (!auth || !auth.canModerate) {
      return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ საერთო შეტყობინების გაგზავნა.' });
    }
    const result = await sendPlatformPushNotification(data, {
      title: title ? String(title).trim() : '🔔 11⁵ კლასი • შეტყობინება',
      body: body ? String(body).trim() : 'შეტყობინებების სისტემა წარმატებით მუშაობს!',
      url: '/',
      tag: 'class11-5-broadcast-' + Date.now(),
      audience: 'all',
    });
    return res.json({ success: true, ...result });
  }

  // Single-device test notification
  const sub = (p.pushSubscriptions || []).find(
    (s) => (endpoint && s.endpoint === endpoint) || (auth && s.userId === auth.user.id)
  );
  if (!sub) {
    return res.status(404).json({
      error:
        'ამ მოწყობილობაზე შეტყობინებები ჯერ არ არის ჩართული — დააჭირეთ ზედა პანელში ზარის ღილაკს 🔔 ჩასართავად!',
    });
  }

  if (auth?.user && (!sub.userId || sub.userId !== auth.user.id)) {
    sub.userId = auth.user.id;
    sub.username = auth.user.username;
    sub.role = auth.role;
    sub.canModerate = auth.canModerate;
    savePlatformCMS(data, 'Linked push subscription on test for @' + auth.user.username);
  }

  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: sub.keys },
      JSON.stringify({
        title: '🔔 11⁵ კლასი • შეტყობინებები ჩართულია!',
        body: auth?.canModerate
          ? 'თქვენ მყისიერად მიიღებთ შეტყობინებას დასადასტურებელ მასალებზე, შემაჯამებლებსა და განცხადებებზე.'
          : 'თქვენ მყისიერად მიიღებთ შეტყობინებას ახალ შემაჯამებლებსა და მნიშვნელოვან განცხადებებზე.',
        url: '/',
        tag: 'class11-5-test-' + Date.now(),
      })
    );
    return res.json({ success: true, sent: 1 });
  } catch (err: any) {
    if ((err?.statusCode === 404 || err?.statusCode === 410) && Array.isArray(p.pushSubscriptions)) {
      p.pushSubscriptions = p.pushSubscriptions.filter((s) => s.endpoint !== sub.endpoint);
      savePlatformCMS(data, 'Removed expired push subscription');
    }
    return res.status(500).json({ error: 'შეტყობინების გაგზავნა ვერ მოხერხდა: ' + (err?.message || 'Unknown error') });
  }
});

// 1. Get Full Platform State (Public — Guests can view all approved content!)
app.get('/api/platform/state', (req: Request, res: Response) => {
  const data = db.getData();
  const p = initPlatformCMS(data);
  const auth = getPlatformAuthUser(req);

  const pendingResourcesCount = p.resources.filter((r) => r.status === 'pending').length;
  const pendingHomeworksCount = p.homeworks.filter((h: any) => h.status === 'pending').length;
  const pendingClubsCount = p.clubs.filter((c: any) => c.status === 'განხილვაშია').length;

  const { users: _omittedUsers, vapidKeys: _omittedVapid, pushSubscriptions: _omittedSubs, ...publicPlatform } = p;

  res.json({
    platform: {
      ...publicPlatform,
      resources: p.resources.map(serializeResourceForClient),
    },
    pendingCounts: {
      resources: pendingResourcesCount,
      homeworks: pendingHomeworksCount,
      clubs: pendingClubsCount,
      total: pendingResourcesCount + pendingHomeworksCount + pendingClubsCount,
    },
    currentUser: auth
      ? {
          id: auth.user.id,
          username: auth.user.username,
          fullName: auth.user.fullName || auth.user.username,
          role: auth.role,
          isAdmin: auth.isAdmin,
          isModerator: auth.isModerator,
          canModerate: auth.canModerate,
        }
      : null,
  });
});

// 2. Platform Student Registration (Frictionless Sign-Up for 11/5 Classmates)
app.post('/api/platform/auth/register', (req: Request, res: Response) => {
  const { username, fullName, password } = req.body || {};
  if (!username || !password || !fullName) {
    return res.status(400).json({ error: 'გთხოვთ შეავსოთ მომხმარებლის სახელი, სახელი/გვარი და პაროლი.' });
  }

  const cleanUsername = String(username).trim().toLowerCase();
  const cleanFullName = String(fullName).trim();

  if (cleanUsername.length < 2) {
    return res.status(400).json({ error: 'მომხმარებლის სახელი უნდა შედგებოდეს მინიმუმ 2 სიმბოლოსგან.' });
  }
  if (String(password).length < 4) {
    return res.status(400).json({ error: 'პაროლი უნდა შედგებოდეს მინიმუმ 4 სიმბოლოსგან.' });
  }

  const data = db.getData();
  const p = initPlatformCMS(data);
  if (!p.users) p.users = {};

  const existing = Object.values(p.users).find(
    (u) => u.username.toLowerCase() === cleanUsername
  );
  if (existing) {
    return res.status(400).json({ error: 'ეს მომხმარებლის სახელი (username) უკვე დაკავებულია.' });
  }

  const id = 'user_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const hashed = hashPassword(String(password));
  const token = generateToken();
  const isAdmin = cleanUsername === 'theiulius' || cleanUsername === 'admin';

  const newUser: PlatformUserAccount = {
    id,
    username: cleanUsername,
    fullName: cleanFullName,
    passwordHash: hashed.hash,
    salt: hashed.salt,
    token,
    tokens: [token],
    role: isAdmin ? 'admin' : 'user',
    isAdmin,
    isModerator: false,
    createdAt: new Date().toISOString(),
  };

  p.users[id] = newUser;
  savePlatformCMS(data, `Platform student registered: @${cleanUsername} (${cleanFullName})`);

  res.json({
    success: true,
    token,
    user: {
      id: newUser.id,
      username: newUser.username,
      fullName: cleanFullName,
      role: isAdmin ? 'admin' : 'user',
      isAdmin,
      isModerator: false,
      canModerate: isAdmin,
    },
  });
});

// 3. Platform Sign-In (11/5 Classmates & Admins)
app.post('/api/platform/auth/login', async (req: Request, res: Response) => {
  const { username, login, password } = req.body || {};
  const loginInput = String(username || login || '').trim();
  if (!loginInput || !password) {
    return res.status(400).json({ error: 'გთხოვთ შეიყვანოთ მომხმარებლის სახელი და პაროლი.' });
  }

  let data = db.getData();
  const p = initPlatformCMS(data);
  if (!p.users) p.users = {};

  let user = Object.values(p.users).find(
    (u) => u.username.toLowerCase() === loginInput.toLowerCase()
  );

  // If the user logging in is 'theiulius' or 'admin' and not yet in p.users, bootstrap them
  if (!user && (loginInput.toLowerCase() === 'theiulius' || loginInput.toLowerCase() === 'admin')) {
    const kclIlia = Object.values(data.users || {}).find(
      (u) => u.username.toLowerCase() === loginInput.toLowerCase()
    );
    const passHash = kclIlia?.passwordHash || hashPassword('admin115').hash;
    const salt = kclIlia?.salt || hashPassword('admin115').salt;
    const id = `user_${loginInput.toLowerCase()}_115`;
    user = {
      id,
      username: loginInput.toLowerCase(),
      fullName: loginInput.toLowerCase() === 'theiulius' ? 'Ilia Shinjiashvili' : '11/5 ადმინი',
      passwordHash: passHash,
      salt: salt,
      role: 'admin',
      isAdmin: true,
      createdAt: new Date().toISOString(),
    };
    p.users[id] = user;
  }

  if (!user) {
    return res.status(401).json({ error: 'მომხმარებელი ვერ მოიძებნა. გთხოვთ გაიაროთ რეგისტრაცია.' });
  }

  const isValid = verifyPassword(String(password), user.passwordHash, user.salt);
  const isEmergencyAdminPass =
    (user.username.toLowerCase() === 'admin' || user.username.toLowerCase() === 'theiulius') &&
    (password === 'admin115' || password === 'komarovi2025' || password === ADMIN_PASSWORD);

  if (!isValid && !isEmergencyAdminPass) {
    return res.status(401).json({ error: 'პაროლი არასწორია.' });
  }

  const token = generateToken();
  addPlatformUserToken(user, token);
  const roles = resolvePlatformRoles(user);
  if (roles.isAdmin) {
    user.role = 'admin';
    user.isAdmin = true;
    user.isModerator = false;
  } else if (roles.isModerator) {
    user.role = 'moderator';
    user.isAdmin = false;
    user.isModerator = true;
  } else {
    user.role = 'user';
    user.isAdmin = false;
    user.isModerator = false;
  }
  savePlatformCMS(data, `Platform user login: @${user.username}`);

  res.json({
    success: true,
    token,
    user: {
      id: user.id,
      username: user.username,
      fullName: user.fullName || user.username,
      role: roles.role,
      isAdmin: roles.isAdmin,
      isModerator: roles.isModerator,
      canModerate: roles.canModerate,
    },
  });
});

// 4. Check Current Platform User Session
app.get('/api/platform/auth/me', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  res.json({
    success: true,
    user: {
      id: auth.user.id,
      username: auth.user.username,
      fullName: auth.user.fullName || auth.user.username,
      role: auth.role,
      isAdmin: auth.isAdmin,
      isModerator: auth.isModerator,
      canModerate: auth.canModerate,
    },
  });
});

// 5. Admin & Moderator: List All 11/5 Class Accounts with PWA / Push Activation Stats
app.get('/api/platform/admin/users', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინისტრატორებსა და მოდერატორებს აქვთ წვდომა.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const subs = p.pushSubscriptions || [];
  const users = Object.values(p.users || {}).map((u) => {
    const roles = resolvePlatformRoles(u);
    const userSubs = subs.filter(
      (s) => s.userId === u.id || (s.username && s.username.toLowerCase() === u.username.toLowerCase())
    );
    const pushEnabled = userSubs.length > 0;
    const pwaInstalled = Boolean(u.pwaInstalled || userSubs.some((s) => s.isStandalone));
    const devices = Array.from(
      new Set([
        ...(u.pwaDevice ? [u.pwaDevice] : []),
        ...userSubs.map((s) => detectDeviceLabel(s.userAgent || '')),
      ])
    );
    const lastActivePushAt =
      userSubs.map((s) => s.updatedAt).sort().pop() || u.pwaInstalledAt || null;

    return {
      id: u.id,
      username: u.username,
      fullName: u.fullName || u.username,
      role: roles.role,
      isAdmin: roles.isAdmin,
      isModerator: roles.isModerator,
      createdAt: u.createdAt,
      pushEnabled,
      pushDevicesCount: userSubs.length,
      pwaInstalled,
      devices,
      lastActivePushAt,
    };
  });

  res.json({
    users,
    summary: {
      totalUsers: users.length,
      pushUsersCount: users.filter((u) => u.pushEnabled).length,
      pwaUsersCount: users.filter((u) => u.pwaInstalled).length,
      bothEnabledCount: users.filter((u) => u.pushEnabled && u.pwaInstalled).length,
      totalSubscribedDevices: subs.length,
    },
  });
});

// Admin: Create Moderator or Student Account for 11/5 Classmate (Admin role cannot be granted)
app.post('/api/platform/admin/users/create', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.isAdmin) {
    return res.status(403).json({ error: 'მხოლოდ ადმინისტრატორებს შეუძლიათ აქაუნთის შექმნა.' });
  }
  const { username, fullName, password, isModerator } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'მომხმარებლის სახელი და პაროლი სავალდებულოა.' });
  }

  const cleanUsername = String(username).trim().toLowerCase();
  const cleanName = String(fullName || username).trim();
  const grantModerator = Boolean(isModerator);
  const data = db.getData();
  const p = initPlatformCMS(data);
  if (!p.users) p.users = {};

  const existing = Object.values(p.users).find((u) => u.username.toLowerCase() === cleanUsername);
  if (existing) {
    const existingRoles = resolvePlatformRoles(existing);
    if (existingRoles.isAdmin) {
      return res.status(403).json({ error: 'ადმინისტრატორის აქაუნთის როლის შეცვლა ან გადაწერა დაუშვებელია.' });
    }
    const hashed = hashPassword(String(password));
    existing.passwordHash = hashed.hash;
    existing.salt = hashed.salt;
    existing.fullName = cleanName;
    existing.role = grantModerator ? 'moderator' : 'user';
    existing.isAdmin = false;
    existing.isModerator = grantModerator;
    savePlatformCMS(data, `Admin updated 11/5 account @${cleanUsername} (moderator=${grantModerator})`);
    return res.json({
      success: true,
      user: {
        id: existing.id,
        username: existing.username,
        fullName: cleanName,
        isAdmin: false,
        isModerator: grantModerator,
        role: existing.role,
      },
    });
  }

  if (cleanUsername === 'theiulius' || cleanUsername === 'admin') {
    return res.status(403).json({ error: 'მთავარი ადმინის აქაუნთის შექმნა აქედან დაუშვებელია.' });
  }

  const id = 'user_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const hashed = hashPassword(String(password));

  const newUser: PlatformUserAccount = {
    id,
    username: cleanUsername,
    fullName: cleanName,
    passwordHash: hashed.hash,
    salt: hashed.salt,
    role: grantModerator ? 'moderator' : 'user',
    isAdmin: false,
    isModerator: grantModerator,
    createdAt: new Date().toISOString(),
  };

  p.users[id] = newUser;
  savePlatformCMS(data, `Admin created 11/5 account @${cleanUsername} (moderator=${grantModerator})`);

  res.json({
    success: true,
    user: {
      id: newUser.id,
      username: newUser.username,
      fullName: cleanName,
      isAdmin: false,
      isModerator: grantModerator,
      role: newUser.role,
    },
  });
});

// Admin: Toggle 11/5 User Moderator Role or Reset Password (Strictly Admin-only; Admin targets protected)
app.post('/api/platform/admin/users/:id/update', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.isAdmin) {
    return res.status(403).json({ error: 'მხოლოდ ადმინისტრატორებს აქვთ წვდომა.' });
  }
  const { id } = req.params;
  const { isModerator, newPassword, fullName } = req.body || {};
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.users?.[id];
  if (!target) {
    return res.status(404).json({ error: 'მომხმარებელი ვერ მოიძებნა.' });
  }

  const targetRoles = resolvePlatformRoles(target);
  if (targetRoles.isAdmin) {
    if (typeof isModerator === 'boolean' || typeof req.body?.isAdmin === 'boolean') {
      return res.status(403).json({ error: 'ადმინისტრატორის სტატუსის შეცვლა ან მოხსნა დაუშვებელია.' });
    }
    if (target.id !== auth.user.id) {
      return res.status(403).json({ error: 'სხვა ადმინისტრატორის აქაუნთის შეცვლა დაუშვებელია.' });
    }
  } else if (typeof isModerator === 'boolean') {
    target.isModerator = isModerator;
    target.isAdmin = false;
    target.role = isModerator ? 'moderator' : 'user';
  }

  if (fullName && String(fullName).trim()) {
    target.fullName = String(fullName).trim();
  }
  if (newPassword && String(newPassword).trim().length >= 4) {
    const hashed = hashPassword(String(newPassword).trim());
    target.passwordHash = hashed.hash;
    target.salt = hashed.salt;
    target.token = undefined;
    target.tokens = [];
  }

  savePlatformCMS(data, `Admin updated 11/5 user @${target.username}`);
  res.json({ success: true });
});

// Admin: Delete 11/5 Class User Account (Strictly Admin-only; primary @theiulius account is protected)
app.delete('/api/platform/admin/users/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.isAdmin) {
    return res.status(403).json({ error: 'მხოლოდ ადმინისტრატორებს აქვთ წვდომა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.users?.[id];
  if (!target) return res.status(404).json({ error: 'მომხმარებელი ვერ მოიძებნა.' });
  const targetRoles = resolvePlatformRoles(target);
  const isOwner = auth.user.username.toLowerCase() === 'theiulius';
  if (target.username.toLowerCase() === 'theiulius' || (targetRoles.isAdmin && !isOwner)) {
    return res.status(403).json({ error: 'მთავარი ადმინისტრატორის აქაუნთის წაშლა დაუშვებელია.' });
  }
  delete p.users[id];
  savePlatformCMS(data, `Admin deleted 11/5 user @${target.username}`);
  res.json({ success: true });
});

// 6. Admin / Moderator: Update Announcement Banner
app.put('/api/platform/announcement', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს აქვთ წვდომა.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const { text, active, type, linkTab } = req.body || {};
  p.announcement = {
    text: String(text || '').trim(),
    active: Boolean(active),
    type: type || 'info',
    linkTab: linkTab || undefined,
    updatedAt: new Date().toISOString(),
  };
  savePlatformCMS(data, `${auth.isAdmin ? 'Admin' : 'Moderator'} updated announcement banner`);
  if (p.announcement.active && p.announcement.text) {
    sendPlatformPushNotification(data, {
      title: '📢 11/5 კლასის განცხადება',
      body: p.announcement.text,
      url: p.announcement.linkTab ? `/?tab=${p.announcement.linkTab}` : '/',
      tag: 'class11-5-announcement',
      audience: 'all',
    }).catch(() => {});
  }
  res.json({ success: true, announcement: p.announcement });
});

// Admin: Update Background Photos Physics & Animation Variables
app.put('/api/platform/physics', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.isAdmin) {
    return res.status(403).json({ error: 'მხოლოდ ადმინისტრატორებს აქვთ წვდომა ფონის ფიზიკის შეცვლაზე.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const { stiffness, damping, mass, adaptiveFastScroll, parallaxDeep, parallaxMid, parallaxNear } = req.body || {};

  p.backgroundPhysics = {
    stiffness: typeof stiffness === 'number' && !isNaN(stiffness) ? Math.max(50, Math.min(1200, stiffness)) : 520,
    damping: typeof damping === 'number' && !isNaN(damping) ? Math.max(5, Math.min(60, damping)) : 15,
    mass: typeof mass === 'number' && !isNaN(mass) ? Math.max(0.01, Math.min(0.5, mass)) : 0.08,
    adaptiveFastScroll: typeof adaptiveFastScroll === 'boolean' ? adaptiveFastScroll : true,
    parallaxDeep: typeof parallaxDeep === 'number' && !isNaN(parallaxDeep) ? Math.max(0.05, Math.min(0.5, parallaxDeep)) : 0.20,
    parallaxMid: typeof parallaxMid === 'number' && !isNaN(parallaxMid) ? Math.max(0.1, Math.min(0.7, parallaxMid)) : 0.32,
    parallaxNear: typeof parallaxNear === 'number' && !isNaN(parallaxNear) ? Math.max(0.15, Math.min(0.9, parallaxNear)) : 0.45,
  };

  savePlatformCMS(data, `Admin updated background physics: stiffness=${p.backgroundPhysics.stiffness}, mass=${p.backgroundPhysics.mass}, damping=${p.backgroundPhysics.damping}, adaptive=${p.backgroundPhysics.adaptiveFastScroll}`);
  res.json({ success: true, backgroundPhysics: p.backgroundPhysics });
});

// 7. Calendar Events CRUD (Admin / Moderator)
app.post('/api/platform/calendar', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ კალენდარში აქტივობის დამატება.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const body = req.body || {};
  if (!body.title || !body.date) {
    return res.status(400).json({ error: 'სათაური და თარიღი სავალდებულოა.' });
  }

  const keyPoints = Array.isArray(body.aiAnalysis?.keyPoints)
    ? body.aiAnalysis.keyPoints
    : Array.isArray(body.keyTopics)
    ? body.keyTopics
    : String(body.keyPoints || body.keyTopics || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

  const newEvent = {
    id: body.id || 'ev_' + Date.now(),
    title: String(body.title).trim(),
    date: String(body.date).trim(),
    endDate: body.endDate ? String(body.endDate).trim() : undefined,
    time: String(body.time || '10:00 - 10:45').trim(),
    mainCategory: body.mainCategory || 'სასწავლო',
    category: body.category || 'შემაჯამებელი',
    description: String(body.description || '').trim(),
    location: String(body.location || body.room || 'კომაროვი, 11/5 აუდიტორია').trim(),
    teacher: body.teacher ? String(body.teacher).trim() : undefined,
    organizer: body.organizer ? String(body.organizer).trim() : undefined,
    aiAnalysis: {
      difficultyScore: String(body.aiAnalysis?.difficultyScore || body.difficulty || '7/10 (საშუალოზე მაღალი)'),
      estimatedHours: String(body.aiAnalysis?.estimatedHours || '2.5 - 3 საათი'),
      strategy: String(
        body.aiAnalysis?.strategy ||
          body.aiSummary ||
          body.description ||
          'გადაიმეორეთ მიმაგრებული კონსპექტი და კლასში განხილული ამოცანები.'
      ),
      keyPoints: keyPoints.length > 0 ? keyPoints : ['გადახედეთ მიმაგრებულ კონსპექტებსა და კომენტარებს'],
      recommendation: String(
        body.aiAnalysis?.recommendation ||
          'ყურადღებით გაეცანით ქვემოთ მიმაგრებულ კონსპექტებს და დასვით კითხვები კომენტარებში.'
      ),
    },
  };

  p.calendarEvents.push(newEvent);
  p.calendarEvents.sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));
  savePlatformCMS(data, `Calendar event added: ${newEvent.title}`);
  sendPlatformPushNotification(data, {
    title: `📅 ${newEvent.category || 'შემაჯამებელი'}: ${newEvent.title}`,
    body: `${newEvent.date} • ${newEvent.time}${newEvent.description ? ' — ' + newEvent.description : ''}`,
    url: '/?tab=calendar',
    tag: `class11-5-event-${newEvent.id}`,
    audience: 'all',
  }).catch(() => {});
  res.json({ success: true, event: newEvent, calendarEvents: p.calendarEvents });
});

app.put('/api/platform/calendar/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ კალენდრის რედაქტირება.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.calendarEvents.findIndex((e: any) => e.id === id);
  if (idx === -1) return res.status(404).json({ error: 'აქტივობა ვერ მოიძებნა.' });

  const body = req.body || {};
  const existing = p.calendarEvents[idx];
  p.calendarEvents[idx] = {
    ...existing,
    ...body,
    id: existing.id,
    keyTopics: Array.isArray(body.keyTopics)
      ? body.keyTopics
      : typeof body.keyTopics === 'string'
      ? body.keyTopics.split(',').map((s: string) => s.trim()).filter(Boolean)
      : existing.keyTopics,
    prepTips: Array.isArray(body.prepTips)
      ? body.prepTips
      : typeof body.prepTips === 'string'
      ? body.prepTips.split('\n').map((s: string) => s.trim()).filter(Boolean)
      : existing.prepTips,
  };
  p.calendarEvents.sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));
  savePlatformCMS(data, `Calendar event updated: ${p.calendarEvents[idx].title}`);
  res.json({ success: true, event: p.calendarEvents[idx], calendarEvents: p.calendarEvents });
});

app.delete('/api/platform/calendar/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ აქტივობის წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.calendarEvents = p.calendarEvents.filter((e: any) => e.id !== id);
  savePlatformCMS(data, `Calendar event deleted: ${id}`);
  res.json({ success: true, calendarEvents: p.calendarEvents });
});

// 8. Homework & Timetable Endpoints (Admins/Moderators auto-approve; Students can submit homework for approval!)
app.post('/api/platform/homework', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'დავალების დასამატებლად გთხოვთ შეხვიდეთ აქაუნთზე.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const body = req.body || {};
  const hwDate = String(body.date || body.forDate || '').trim();
  if (!body.subject || !body.title || !hwDate) {
    return res.status(400).json({ error: 'საგანი, თარიღი და დავალების სათაური სავალდებულოა.' });
  }

  const newHw = {
    id: 'hw_' + Date.now(),
    date: hwDate,
    displayDate: String(body.displayDate || hwDate).trim(),
    dayOfWeek: String(body.dayOfWeek || 'სასწავლო დღე').trim(),
    subject: String(body.subject).trim(),
    teacher: String(body.teacher || '11/5 პედაგოგი').trim(),
    title: String(body.title).trim(),
    notes: String(body.notes || body.details || '').trim(),
    authorName: auth.user.realName || auth.user.managerName || auth.user.username,
    authorUsername: auth.user.username,
    status: auth.canModerate ? 'approved' : 'pending',
    createdAt: new Date().toISOString(),
  };

  p.homeworks.push(newHw);
  savePlatformCMS(data, `Homework added (${newHw.status}): ${newHw.title}`);
  if (newHw.status === 'pending') {
    sendPlatformPushNotification(data, {
      title: '📝 ახალი დავალება დასადასტურებლად!',
      body: `${newHw.subject}: ${newHw.title} (@${auth.user.username})`,
      url: '/?tab=homework',
      tag: `class11-5-hw-pending-${newHw.id}`,
      audience: 'moderators',
    }).catch(() => {});
  }
  res.json({ success: true, homework: newHw, homeworks: p.homeworks });
});

app.put('/api/platform/homework/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'ავტორიზაცია სავალდებულოა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.homeworks.findIndex((h: any) => h.id === id);
  if (idx === -1) return res.status(404).json({ error: 'დავალება ვერ მოიძებნა.' });

  const existing = p.homeworks[idx] as any;
  if (!auth.canModerate && existing.authorUsername !== auth.user.username) {
    return res.status(403).json({ error: 'მხოლოდ ავტორს, მოდერატორს ან ადმინს შეუძლია დავალების რედაქტირება.' });
  }

  p.homeworks[idx] = { ...existing, ...req.body, id };
  savePlatformCMS(data, `Homework updated: ${p.homeworks[idx].title}`);
  res.json({ success: true, homework: p.homeworks[idx], homeworks: p.homeworks });
});

app.post('/api/platform/homework/:id/status', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ დავალების დადასტურება.' });
  }
  const { id } = req.params;
  const { status } = req.body || {};
  const data = db.getData();
  const p = initPlatformCMS(data);
  const hw = p.homeworks.find((h: any) => h.id === id);
  if (!hw) return res.status(404).json({ error: 'დავალება ვერ მოიძებნა.' });

  if (status === 'rejected') {
    p.homeworks = p.homeworks.filter((h: any) => h.id !== id);
  } else {
    hw.status = 'approved';
  }
  savePlatformCMS(data, `Homework moderated (${status}): ${hw.title}`);
  res.json({ success: true, homeworks: p.homeworks });
});

app.delete('/api/platform/homework/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ დავალების წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.homeworks = p.homeworks.filter((h: any) => h.id !== id);
  savePlatformCMS(data, `Homework deleted: ${id}`);
  res.json({ success: true, homeworks: p.homeworks });
});

// Update Class Timetable (Admin / Moderator)
app.put('/api/platform/timetable', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ ცხრილის რედაქტირება.' });
  }
  const { timetable } = req.body || {};
  if (!Array.isArray(timetable)) {
    return res.status(400).json({ error: 'ცხრილის ფორმატი არასწორია.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.timetable = timetable;
  savePlatformCMS(data, `Class timetable updated by ${auth.isAdmin ? 'admin' : 'moderator'}`);
  res.json({ success: true, timetable: p.timetable });
});

// 9. Study Resources / Summaries (კონსპექტები & მასალები) — Binary Attachment Serving + CRUD
app.get('/api/platform/resources/:id/attachment/:index', async (req: Request, res: Response) => {
  const { id, index } = req.params;
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0) {
    return res.status(400).json({ error: 'Invalid attachment index' });
  }

  const data = db.getData();
  const p = initPlatformCMS(data);
  const resource = p.resources.find((r) => r.id === id);
  if (!resource) {
    return res.status(404).json({ error: 'მასალა ვერ მოიძებნა.' });
  }

  const blob = await loadResourceAttachmentBlob(id);
  const att =
    blob?.attachments && blob.attachments.length > 0
      ? blob.attachments[idx]
      : idx === 0 && blob?.attachmentDataUrl
      ? { name: blob.attachmentName || resource.attachmentName || 'file', dataUrl: blob.attachmentDataUrl }
      : Array.isArray(resource.attachments) && resource.attachments.length > 0
      ? resource.attachments[idx]
      : idx === 0 && resource.attachmentDataUrl
      ? { name: resource.attachmentName || 'file', dataUrl: resource.attachmentDataUrl }
      : undefined;

  if (!att || !att.dataUrl) {
    return res.status(404).json({ error: 'ფაილი ვერ მოიძებნა.' });
  }

  if (!att.dataUrl.startsWith('data:')) {
    return res.redirect(att.dataUrl);
  }

  const match = att.dataUrl.match(/^data:([^;,]+)?(?:;(base64))?,(.*)$/s);
  if (!match) {
    return res.status(400).json({ error: 'Malformed attachment data' });
  }

  const mime = att.mimeType || match[1] || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const buf = isBase64
    ? Buffer.from(match[3], 'base64')
    : Buffer.from(decodeURIComponent(match[3]), 'utf-8');

  const safeDisposition =
    mime.includes('svg') || mime.includes('html') || mime.includes('xml') ? 'attachment' : 'inline';

  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  if (att.name) {
    res.setHeader(
      'Content-Disposition',
      `${safeDisposition}; filename*=UTF-8''${encodeURIComponent(att.name)}`
    );
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
    const total = buf.byteLength;
    const start = startStr ? parseInt(startStr, 10) : Math.max(0, total - parseInt(endStr || '0', 10));
    const end = endStr && startStr ? Math.min(total - 1, parseInt(endStr, 10)) : total - 1;
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < total) {
      const chunk = buf.subarray(start, end + 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(chunk.byteLength));
      return res.end(chunk);
    }
  }

  res.setHeader('Content-Length', String(buf.byteLength));
  return res.end(buf);
});

app.post('/api/platform/resources', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'მასალის/კონსპექტის ასატვირთად გთხოვთ შეხვიდეთ აქაუნთზე.' });
  }
  const body = req.body || {};

  const parsedAttachments = Array.isArray(body.attachments)
    ? body.attachments
        .filter((a: any) => a && a.name && a.dataUrl)
        .map((a: any) => ({
          name: String(a.name).trim(),
          dataUrl: String(a.dataUrl),
          size: typeof a.size === 'number' ? a.size : undefined,
          mimeType: a.mimeType ? String(a.mimeType) : undefined,
        }))
    : undefined;

  const firstAtt = parsedAttachments && parsedAttachments.length > 0 ? parsedAttachments[0] : undefined;
  const hasAnyContent =
    Boolean(firstAtt) ||
    Boolean(body.attachmentDataUrl) ||
    Boolean(body.title && String(body.title).trim()) ||
    Boolean(body.description && String(body.description).trim()) ||
    Boolean(body.content && String(body.content).trim()) ||
    Boolean(body.linkUrl && String(body.linkUrl).trim());

  if (!hasAnyContent) {
    return res.status(400).json({ error: 'გთხოვთ მიამაგროთ ფაილი/ფოტო ან ჩაწეროთ ტექსტი/ბმული.' });
  }

  const data = db.getData();
  const p = initPlatformCMS(data);

  const newResourceId = 'res_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const hasAttachments = Boolean(
    (parsedAttachments && parsedAttachments.length > 0) || body.attachmentDataUrl
  );

  if (hasAttachments) {
    const blob: StoredAttachmentBlob = {
      attachments:
        parsedAttachments && parsedAttachments.length > 0 ? parsedAttachments : undefined,
      attachmentDataUrl:
        parsedAttachments && parsedAttachments.length > 0
          ? undefined
          : body.attachmentDataUrl
          ? String(body.attachmentDataUrl)
          : undefined,
      attachmentName: body.attachmentName ? String(body.attachmentName).trim() : firstAtt?.name,
    };
    void writeAttachmentBlobLocal(newResourceId, blob);
    void uploadAttachmentBlobToGitHub(newResourceId, blob);
  }

  const newResource: PlatformResource = {
    id: newResourceId,
    title: body.title ? String(body.title).trim() : '',
    description: body.description ? String(body.description).trim() : '',
    content: body.content ? String(body.content).trim() : undefined,
    linkUrl: body.linkUrl ? String(body.linkUrl).trim() : undefined,
    attachmentName: body.attachmentName ? String(body.attachmentName).trim() : firstAtt?.name,
    // Keep db.json lightweight (~1.5 MB total): store metadata only in db.data while binary blobs live in data/attachments/
    attachments:
      parsedAttachments && parsedAttachments.length > 0
        ? (parsedAttachments.map((a: any) => ({
            name: a.name,
            size: a.size,
            mimeType: a.mimeType || parseDataUrlMime(a.dataUrl),
          })) as any)
        : undefined,
    resourceType: body.resourceType || 'კონსპექტი',
    subject: body.subject ? String(body.subject).trim() : 'ზოგადი',
    targetType: body.targetType || 'general',
    targetId: body.targetId ? String(body.targetId).trim() : undefined,
    targetTitle: body.targetTitle ? String(body.targetTitle).trim() : undefined,
    authorId: auth.user.id,
    authorName: auth.user.realName || auth.user.managerName || auth.user.username,
    authorUsername: auth.user.username,
    status: auth.canModerate ? 'approved' : 'pending',
    createdAt: new Date().toISOString(),
    approvedBy: auth.canModerate ? auth.user.username : undefined,
    upvotes: 1,
    upvotedBy: [auth.user.id],
  };

  p.resources.unshift(newResource);
  savePlatformCMS(data, `Resource uploaded (${newResource.status}): ${newResource.title || 'untitled'} by @${auth.user.username}`);
  if (newResource.status === 'pending') {
    sendPlatformPushNotification(data, {
      title: '📥 ახალი მასალა დასადასტურებლად!',
      body: `@${auth.user.username}-მ ატვირთა: ${newResource.title || newResource.subject || 'ფოტო / მასალა'}`,
      url: '/?tab=homework',
      tag: `class11-5-res-pending-${newResource.id}`,
      audience: 'moderators',
    }).catch(() => {});
  }
  res.json({
    success: true,
    resource: serializeResourceForClient(newResource),
    resources: p.resources.map(serializeResourceForClient),
  });
});

app.put('/api/platform/resources/:id', async (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'ავტორიზაცია სავალდებულოა.' });
  }
  const { id } = req.params;
  const body = req.body || {};
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.resources.findIndex((r) => r.id === id);
  if (idx === -1) return res.status(404).json({ error: 'მასალა ვერ მოიძებნა.' });

  const existing = p.resources[idx];
  if (!auth.canModerate && existing.authorId !== auth.user.id && existing.authorUsername !== auth.user.username) {
    return res.status(403).json({ error: 'მხოლოდ ავტორს, მოდერატორს ან ადმინს შეუძლია მასალის რედაქტირება.' });
  }

  const parsedAttachments = Array.isArray(body.attachments)
    ? await resolveEditedResourceAttachments(existing, body.attachments)
    : undefined;

  const firstAtt = parsedAttachments && parsedAttachments.length > 0 ? parsedAttachments[0] : undefined;

  if (parsedAttachments && parsedAttachments.length > 0) {
    const blob: StoredAttachmentBlob = {
      attachments: parsedAttachments,
      attachmentName: firstAtt?.name,
    };
    void writeAttachmentBlobLocal(id, blob);
    void uploadAttachmentBlobToGitHub(id, blob);
  } else if (Array.isArray(body.attachments) && body.attachments.length === 0) {
    void deleteAttachmentBlob(id);
  }

  p.resources[idx] = {
    ...existing,
    title: body.title !== undefined ? String(body.title).trim() : existing.title,
    description: body.description !== undefined ? String(body.description).trim() : existing.description,
    content: body.content !== undefined ? (body.content ? String(body.content).trim() : undefined) : existing.content,
    linkUrl: body.linkUrl !== undefined ? (body.linkUrl ? String(body.linkUrl).trim() : undefined) : existing.linkUrl,
    resourceType: body.resourceType || existing.resourceType,
    attachments:
      parsedAttachments !== undefined
        ? parsedAttachments.length > 0
          ? (parsedAttachments.map((a) => ({
              name: a.name,
              size: a.size,
              mimeType: a.mimeType || parseDataUrlMime(a.dataUrl),
            })) as any)
          : undefined
        : existing.attachments,
    attachmentName:
      parsedAttachments !== undefined ? firstAtt?.name : existing.attachmentName,
    attachmentDataUrl: parsedAttachments !== undefined ? undefined : existing.attachmentDataUrl,
  };

  savePlatformCMS(data, `Resource updated: ${p.resources[idx].title || id}`);
  res.json({
    success: true,
    resource: serializeResourceForClient(p.resources[idx]),
    resources: p.resources.map(serializeResourceForClient),
  });
});

app.post('/api/platform/resources/:id/status', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ მასალის დადასტურება.' });
  }
  const { id } = req.params;
  const { status } = req.body || {};
  const data = db.getData();
  const p = initPlatformCMS(data);
  const resItem = p.resources.find((r) => r.id === id);
  if (!resItem) return res.status(404).json({ error: 'მასალა ვერ მოიძებნა.' });

  if (status === 'rejected') {
    resItem.status = 'rejected';
  } else {
    resItem.status = 'approved';
    resItem.approvedBy = auth.user.username;
    sendPlatformPushNotification(data, {
      title: '✅ შენი ატვირთული მასალა დადასტურდა!',
      body: `${resItem.title || resItem.subject || 'მასალა'} უკვე ხელმისაწვდომია ყველასთვის.`,
      url: '/?tab=homework',
      tag: `class11-5-res-approved-${resItem.id}`,
      audience: { userId: resItem.authorId, username: resItem.authorUsername },
    }).catch(() => {});
  }
  savePlatformCMS(data, `${auth.isAdmin ? 'Admin' : 'Moderator'} ${status} resource: ${resItem.title}`);
  res.json({
    success: true,
    resource: serializeResourceForClient(resItem),
    resources: p.resources.map(serializeResourceForClient),
  });
});

app.delete('/api/platform/resources/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) return res.status(401).json({ error: 'ავტორიზაცია სავალდებულოა.' });
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.resources.find((r) => r.id === id);
  if (!target) return res.status(404).json({ error: 'მასალა ვერ მოიძებნა.' });
  if (!auth.canModerate && target.authorId !== auth.user.id) {
    return res.status(403).json({ error: 'მხოლოდ ავტორს, მოდერატორს ან ადმინს შეუძლია წაშლა.' });
  }
  p.resources = p.resources.filter((r) => r.id !== id);
  void deleteAttachmentBlob(id);
  savePlatformCMS(data, `Resource deleted: ${target.title}`);
  res.json({ success: true, resources: p.resources.map(serializeResourceForClient) });
});

app.post('/api/platform/resources/:id/upvote', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.resources.find((r) => r.id === id);
  if (!target) return res.status(404).json({ error: 'მასალა ვერ მოიძებნა.' });

  const voterKey = auth ? auth.user.id : getClientIp(req);
  if (!Array.isArray(target.upvotedBy)) target.upvotedBy = [];
  if (target.upvotedBy.includes(voterKey)) {
    target.upvotedBy = target.upvotedBy.filter((k) => k !== voterKey);
    target.upvotes = Math.max(0, (target.upvotes || 1) - 1);
  } else {
    target.upvotedBy.push(voterKey);
    target.upvotes = (target.upvotes || 0) + 1;
  }
  savePlatformCMS(data, `Resource upvoted: ${target.title}`);
  res.json({
    success: true,
    resource: serializeResourceForClient(target),
    resources: p.resources.map(serializeResourceForClient),
  });
});

// 10. Universal Comments (Events, Homeworks, Resources, Ideas, Opportunities, Clubs, General)
app.post('/api/platform/comments', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) {
    return res.status(401).json({ error: 'კომენტარის დასატოვებლად გთხოვთ შეხვიდეთ აქაუნთზე.' });
  }
  const { targetType, targetId, content } = req.body || {};
  if (!targetType || !targetId || !content || !String(content).trim()) {
    return res.status(400).json({ error: 'კომენტარის ტექსტი სავალდებულოა.' });
  }

  const data = db.getData();
  const p = initPlatformCMS(data);
  const newComment: PlatformComment = {
    id: 'cmt_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    targetType,
    targetId: String(targetId),
    authorId: auth.user.id,
    authorName: auth.user.realName || auth.user.managerName || auth.user.username,
    authorUsername: auth.user.username,
    isAdmin: auth.isAdmin,
    isModerator: auth.isModerator,
    content: String(content).trim(),
    createdAt: new Date().toISOString(),
    isPinned: false,
  };

  p.comments.push(newComment);
  savePlatformCMS(data, `New comment on ${targetType}:${targetId} by @${auth.user.username}`);
  res.json({ success: true, comment: newComment, comments: p.comments });
});

app.delete('/api/platform/comments/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth) return res.status(401).json({ error: 'ავტორიზაცია სავალდებულოა.' });
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.comments.find((c) => c.id === id);
  if (!target) return res.status(404).json({ error: 'კომენტარი ვერ მოიძებნა.' });
  if (!auth.canModerate && target.authorId !== auth.user.id) {
    return res.status(403).json({ error: 'მხოლოდ კომენტარის ავტორს, მოდერატორს ან ადმინს შეუძლია წაშლა.' });
  }
  if (target.isAdmin && !auth.isAdmin && target.authorId !== auth.user.id) {
    return res.status(403).json({ error: 'მოდერატორს არ შეუძლია ადმინისტრატორის კომენტარის წაშლა.' });
  }
  p.comments = p.comments.filter((c) => c.id !== id);
  savePlatformCMS(data, `Comment deleted: ${id}`);
  res.json({ success: true, comments: p.comments });
});

app.post('/api/platform/comments/:id/pin', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ კომენტარის მიმაგრება.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.comments.find((c) => c.id === id);
  if (!target) return res.status(404).json({ error: 'კომენტარი ვერ მოიძებნა.' });
  target.isPinned = !target.isPinned;
  savePlatformCMS(data, `Comment pin toggled: ${id}`);
  res.json({ success: true, comments: p.comments });
});

// 11. Opportunities / Alumni Sessions CRUD & RSVP
app.post('/api/platform/opportunities', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ სესიის დამატება.' });
  }
  const body = req.body || {};
  if (!body.speaker) {
    return res.status(400).json({ error: 'სპიკერი სავალდებულოა.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const newOpp = {
    id: 'opp_' + Date.now(),
    speaker: String(body.speaker).trim(),
    university: String(body.university || body.speakerRole || 'უნივერსიტეტი').trim(),
    badge: String(body.badge || 'ZOOM შეხვედრა').trim(),
    topic: String(body.topic || body.title || '').trim(),
    description: String(body.description || body.highlight || '').trim(),
    date: String(body.date || 'უახლოეს კვირაში').trim(),
    time: String(body.time || '19:30').trim(),
    location: String(body.location || 'Zoom').trim(),
    commonAppDetails: Array.isArray(body.commonAppDetails)
      ? body.commonAppDetails
      : String(body.commonAppDetails || body.tags || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
    keyAdvice: [],
    rsvpCount: Number(body.rsvpCount) || 1,
    rsvpUsers: [],
  };
  p.opportunities.unshift(newOpp);
  savePlatformCMS(data, `Opportunity added: ${newOpp.speaker}`);
  res.json({ success: true, opportunity: newOpp, opportunities: p.opportunities });
});

app.put('/api/platform/opportunities/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს აქვთ წვდომა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.opportunities.findIndex((o: any) => o.id === id);
  if (idx === -1) return res.status(404).json({ error: 'სესია ვერ მოიძებნა.' });
  p.opportunities[idx] = { ...p.opportunities[idx], ...req.body, id };
  savePlatformCMS(data, `Opportunity updated: ${p.opportunities[idx].speaker}`);
  res.json({ success: true, opportunities: p.opportunities });
});

app.delete('/api/platform/opportunities/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს აქვთ წვდომა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.opportunities = p.opportunities.filter((o: any) => o.id !== id);
  savePlatformCMS(data, `Opportunity deleted: ${id}`);
  res.json({ success: true, opportunities: p.opportunities });
});

app.post('/api/platform/opportunities/:id/rsvp', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

app.post('/api/platform/opportunities/:id/question', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

// 12. Ideas Board CRUD & Upvote (Section Locked: coming soon!)
app.post('/api/platform/ideas', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

app.put('/api/platform/ideas/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ სტატუსის შეცვლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.ideas.findIndex((i: any) => i.id === id);
  if (idx === -1) return res.status(404).json({ error: 'იდეა ვერ მოიძებნა.' });
  p.ideas[idx] = { ...p.ideas[idx], ...req.body, id };
  savePlatformCMS(data, `Idea updated: ${p.ideas[idx].title}`);
  res.json({ success: true, ideas: p.ideas });
});

app.delete('/api/platform/ideas/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ იდეის წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.ideas = p.ideas.filter((i: any) => i.id !== id);
  savePlatformCMS(data, `Idea deleted: ${id}`);
  res.json({ success: true, ideas: p.ideas });
});

app.post('/api/platform/ideas/:id/upvote', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

// 13. Clubs & Initiatives CRUD (Section Locked: coming soon!)
app.post('/api/platform/clubs', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

app.put('/api/platform/clubs/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ კლუბის სტატუსის შეცვლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const idx = p.clubs.findIndex((c: any) => c.id === id);
  if (idx === -1) return res.status(404).json({ error: 'კლუბი ვერ მოიძებნა.' });
  p.clubs[idx] = { ...p.clubs[idx], ...req.body, id };
  savePlatformCMS(data, `Club updated: ${p.clubs[idx].name}`);
  res.json({ success: true, clubs: p.clubs });
});

app.delete('/api/platform/clubs/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ კლუბის წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.clubs = p.clubs.filter((c: any) => c.id !== id);
  savePlatformCMS(data, `Club deleted: ${id}`);
  res.json({ success: true, clubs: p.clubs });
});

// 14. Study Pods (Section Locked: coming soon!)
app.post('/api/platform/study-pods', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

app.post('/api/platform/study-pods/:id/join', (_req: Request, res: Response) => {
  return res.status(403).json({ error: 'coming soon!' });
});

app.delete('/api/platform/study-pods/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  p.studyPods = p.studyPods.filter((s: any) => s.id !== id);
  savePlatformCMS(data, `Study pod deleted: ${id}`);
  res.json({ success: true, studyPods: p.studyPods });
});

// 15. Archive Study Packs (არქივი) CRUD
app.post('/api/platform/archive', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ არქივში მოდულის დამატება.' });
  }
  const body = req.body || {};
  if (!body.title || !body.subject) {
    return res.status(400).json({ error: 'სათაური და საგანი სავალდებულოა.' });
  }
  const data = db.getData();
  const p = initPlatformCMS(data);
  const newPack: ArchiveStudyPack = {
    id: 'arch_' + Date.now(),
    title: String(body.title).trim(),
    subject: String(body.subject).trim(),
    teacher: body.teacher ? String(body.teacher).trim() : undefined,
    date: String(body.date || new Date().toISOString().slice(0, 10)).trim(),
    description: String(body.description || '').trim(),
    badge: String(body.badge || 'არქივის მასალა').trim(),
    isBuiltInGeorgianQuiz: false,
    content: body.content ? String(body.content).trim() : undefined,
    linkUrl: body.linkUrl ? String(body.linkUrl).trim() : undefined,
    keyTopics: Array.isArray(body.keyTopics)
      ? body.keyTopics
      : String(body.keyTopics || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
    createdBy: auth.user.username,
    createdAt: new Date().toISOString(),
  };
  p.archivePacks.push(newPack);
  savePlatformCMS(data, `Archive pack added: ${newPack.title}`);
  res.json({ success: true, archivePacks: p.archivePacks });
});

app.delete('/api/platform/archive/:id', (req: Request, res: Response) => {
  const auth = getPlatformAuthUser(req);
  if (!auth || !auth.canModerate) {
    return res.status(403).json({ error: 'მხოლოდ ადმინებს და მოდერატორებს შეუძლიათ წაშლა.' });
  }
  const { id } = req.params;
  const data = db.getData();
  const p = initPlatformCMS(data);
  const target = p.archivePacks.find((a) => a.id === id);
  if (target?.isBuiltInGeorgianQuiz) {
    return res.status(400).json({ error: 'ქართულის ძირითადი ქვიზის არქივიდან წაშლა დაუშვებელია.' });
  }
  p.archivePacks = p.archivePacks.filter((a) => a.id !== id);
  savePlatformCMS(data, `Archive pack deleted: ${id}`);
  res.json({ success: true, archivePacks: p.archivePacks });
});

// Global JSON error handler (prevents default Express HTML error pages for payload too large, bad JSON, etc.)
app.use((err: any, req: Request, res: Response, next: any) => {
  console.error('[API Error]', err?.message || err);
  if (err?.status === 413 || err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'ფოტოს ზომა ძალიან დიდია (Photo size exceeds maximum allowed limit).' });
  }
  return res.status(err?.status || 500).json({ error: err?.message || 'Server error' });
});

// Static assets in production (with in-memory gzip for text/JS/CSS bundles and long-term caching)
const clientDist = path.join(__dirname, '../dist');
const STATIC_GZIP_CACHE = new Map<string, { buf: Buffer; mime: string }>();
const GZIPPABLE_MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function applyStaticCacheHeaders(res: Response, filePath: string): void {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (filePath.endsWith(`${path.sep}sw.js`)) {
    res.setHeader('Cache-Control', 'no-cache');
  } else if (
    filePath.includes(`${path.sep}class-photos${path.sep}`) ||
    filePath.includes(`${path.sep}icons${path.sep}`) ||
    filePath.includes(`${path.sep}fonts${path.sep}`) ||
    filePath.includes(`${path.sep}quiz${path.sep}`) ||
    filePath.includes(`${path.sep}videos${path.sep}`)
  ) {
    res.setHeader('Cache-Control', 'public, max-age=2592000');
  }
}

app.use((req: Request, res: Response, next: any) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!acceptEnc.includes('gzip')) return next();

  const ext = path.extname(req.path).toLowerCase();
  const mime = GZIPPABLE_MIME_BY_EXT[ext];
  if (!mime) return next();

  const cleanRel = path.posix.normalize(req.path).replace(/^\/+/, '');
  if (cleanRel.startsWith('..') || cleanRel.includes('/../')) return next();
  const fullPath = path.resolve(clientDist, cleanRel);
  if (!fullPath.startsWith(path.resolve(clientDist) + path.sep)) return next();

  try {
    let entry = STATIC_GZIP_CACHE.get(fullPath);
    if (!entry) {
      if (!fs.existsSync(fullPath)) return next();
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size < 1024) return next();
      const raw = fs.readFileSync(fullPath);
      const gz = zlib.gzipSync(raw, { level: 6 });
      entry = { buf: gz, mime };
      if (STATIC_GZIP_CACHE.size < 40) {
        STATIC_GZIP_CACHE.set(fullPath, entry);
      }
    }
    res.setHeader('Content-Type', entry.mime);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(entry.buf.byteLength));
    applyStaticCacheHeaders(res, fullPath);
    if (req.method === 'HEAD') return res.end();
    return res.end(entry.buf);
  } catch {
    return next();
  }
});

app.use(express.static(clientDist, {
  setHeaders: (res, filePath) => {
    applyStaticCacheHeaders(res, filePath);
  }
}));

app.use((req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(clientDist, 'index.html'));
});

export function applyPositionChangesAndRemediation(data: any): boolean {
  let modified = false;

  // 1. Ensure player positions match new official roles
  if (data.players) {
    if (data.players['p_10_5_shakarishvili'] && data.players['p_10_5_shakarishvili'].position !== 'DEF') {
      data.players['p_10_5_shakarishvili'].position = 'DEF';
      modified = true;
    }
    if (data.players['p_12_3_vashakmadze'] && data.players['p_12_3_vashakmadze'].position !== 'FWD') {
      data.players['p_12_3_vashakmadze'].position = 'FWD';
      modified = true;
    }
    if (data.players['p_12_3_palelashvili'] && data.players['p_12_3_palelashvili'].position !== 'FWD') {
      data.players['p_12_3_palelashvili'].position = 'FWD';
      modified = true;
    }
  }

  // 2. (Completed) Remediation free transfers for GW1 holders have already been granted.

  // 3. (Completed) Position-changed players have been refunded and may now be purchased legally as DEF/FWD.

  // 4. Ensure Nikoloz Kirtadze (user_1790456870935) has TC active for GW2 and not locked in GW1
  const kirtadze = data.managers?.['user_1790456870935'];
  if (kirtadze?.squad) {
    if (kirtadze.squad.gameweekChips?.[1] === 'triple_captain' || kirtadze.squad.gameweekChips?.['1'] === 'triple_captain') {
      delete kirtadze.squad.gameweekChips[1];
      delete kirtadze.squad.gameweekChips['1'];
      kirtadze.squad.activeChip = 'triple_captain';
      kirtadze.squad.gameweekChips = kirtadze.squad.gameweekChips || {};
      kirtadze.squad.gameweekChips[2] = 'triple_captain';
      kirtadze.squad.usedChips = kirtadze.squad.usedChips || { triple_captain: false, bench_boost: false, wildcard: false };
      kirtadze.squad.usedChips.triple_captain = false;
      modified = true;
      console.log('[Remediation] Corrected Nikoloz Kirtadze TC: disabled in GW1 and activated for GW2.');
    }
  }

  // 5. Ensure Gega Vashakmadze (user_1790456463804) has Wildcard active for GW2 and not locked in GW1, and FT reduced by 1
  const gega = data.managers?.['user_1790456463804'];
  if (gega?.squad) {
    if (gega.squad.gameweekChips?.[1] === 'wildcard' || gega.squad.gameweekChips?.['1'] === 'wildcard') {
      delete gega.squad.gameweekChips[1];
      delete gega.squad.gameweekChips['1'];
      gega.squad.activeChip = 'wildcard';
      gega.squad.gameweekChips = gega.squad.gameweekChips || {};
      gega.squad.gameweekChips[2] = 'wildcard';
      gega.squad.usedChips = gega.squad.usedChips || { triple_captain: false, bench_boost: false, wildcard: false };
      gega.squad.usedChips.wildcard = false;
      gega.squad.freeTransfers = 2;
      gega.squad.startFreeTransfers = 2;
      modified = true;
      console.log('[Remediation] Corrected Gega Vashakmadze Wildcard: disabled in GW1 and activated for GW2, FT set to 2.');
    }
  }

  return modified;
}

// Startup initialization: load latest database from GitHub data branch
async function startServer() {
  console.log('[Startup] Syncing latest database from data branch before accepting traffic...');
  try {
    const syncRes = await syncDatabaseFromGitHub(undefined, true);
    if (syncRes.success) {
      console.log(`[Startup] GitHub database sync successful (changed: ${syncRes.changed})`);
    } else {
      console.warn(`[Startup] GitHub database sync skipped/failed: ${syncRes.error}`);
    }
  } catch (e) {
    console.warn('[Startup] Initial GitHub database sync exception:', e);
  }

  // Ensure all finished fixtures have their player stats and manager points fully calculated
  try {
    const data = db.getData();
    const hadDgiBefore = Boolean(
      data.platform?.users &&
        Object.entries(data.platform.users).some(
          ([uid, acc]) =>
            uid === 'user_1794331064867_659' ||
            (acc?.username && acc.username.trim().toLowerCase() === 'dgi')
        )
    );
    const hadOldIkakabadze = Boolean(
      data.platform?.users &&
        Object.values(data.platform.users).some(
          (acc) => acc?.username && acc.username.trim().toLowerCase() === 'ikakabadze989@gmail.com'
        )
    );
    initPlatformCMS(data);
    applyPositionChangesAndRemediation(data);
    const statsSynced = syncAllFinishedFixturesStats(data);
    recalculateAllManagersLeaguePoints(data);
    if (hadDgiBefore || hadOldIkakabadze) {
      savePlatformCMS(
        data,
        hadOldIkakabadze
          ? 'Renamed @ikakabadze989@gmail.com to @iraklius'
          : 'Removed admin account @dgi'
      );
    } else {
      db.saveSilent();
    }
    console.log('[Startup] Verified and synced player stats, positions, and manager points.');
  } catch (e) {
    console.warn('[Startup] Error auto-syncing finished fixtures stats:', e);
  }

  app.listen(PORT, () => {
    console.log(`Premier League Fantasy server running on port ${PORT}`);
    setTimeout(() => {
      void migrateLegacyInlineAttachmentsInBackground();
    }, 1500);
  });
}

startServer();

const handleGracefulShutdown = () => {
  db.saveSyncSilent();
  process.exit(0);
};
process.on('SIGTERM', handleGracefulShutdown);
process.on('SIGINT', handleGracefulShutdown);

// Periodic background sync from GitHub every 5 minutes only if server is completely idle (no pending local writes)
setInterval(() => {
  if (!hasPendingLocalChanges && !isCommittingToGitHub && Date.now() - lastLocalWriteTime > 60000) {
    syncDatabaseFromGitHub(undefined, false).catch(() => {});
  }
}, 300000);
