const express = require("express");
const http = require("http");
const { randomUUID, timingSafeEqual } = require("crypto");
const { Pool } = require("pg");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json({ limit: "6mb" }));
app.use(express.static("public"));

// Neon Managed Auth is hosted by Neon. These URLs are public endpoints, not secrets.
const NEON_AUTH_BASE_URL = (
  process.env.NEON_AUTH_BASE_URL ||
  "https://ep-soft-smoke-bnwfsqoe.neonauth.c-10.us-east-2.aws.neon.tech/neondb/auth"
).replace(/\/+$/, "");
const NEON_AUTH_JWKS_URL =
  process.env.NEON_AUTH_JWKS_URL ||
  `${NEON_AUTH_BASE_URL}/.well-known/jwks.json`;
const NEON_AUTH_ISSUER = new URL(NEON_AUTH_BASE_URL).origin;

// Keep the application database connection on the server only.
// The game remains playable as a guest when DATABASE_URL has not been added yet.
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

let neonJwks = null;

async function verifyNeonAuthToken(token) {
  if (typeof token !== "string" || !token.trim()) {
    throw new Error("Missing authentication token.");
  }

  const { createRemoteJWKSet, jwtVerify } = await import("jose");
  if (!neonJwks) {
    neonJwks = createRemoteJWKSet(new URL(NEON_AUTH_JWKS_URL));
  }

  const { payload } = await jwtVerify(token, neonJwks, {
    issuer: NEON_AUTH_ISSUER
  });

  if (typeof payload.sub !== "string") {
    throw new Error("The authentication token has no user ID.");
  }

  return payload.sub;
}

async function requireAccountAuth(req, res, next) {
  if (!pool) {
    return res.status(503).json({
      error: "Account saving is not configured yet. Add DATABASE_URL in Render."
    });
  }

  const header = String(req.headers.authorization || "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: "Please sign in to use your account." });
  }

  try {
    req.accountUserId = await verifyNeonAuthToken(match[1]);
    next();
  } catch (error) {
    return res.status(401).json({ error: "Your sign-in expired. Please sign in again." });
  }
}


// Privacy-conscious website analytics. Only random browser IDs and timestamps
// are stored; names, email addresses, and IP addresses are not written here.
let analyticsSchemaPromise = null;

function ensureAnalyticsSchema() {
  if (!pool) {
    return Promise.reject(new Error("DATABASE_URL is not configured."));
  }

  if (!analyticsSchemaPromise) {
    analyticsSchemaPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.site_analytics_visitors (
          visitor_id UUID PRIMARY KEY,
          first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_visit_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.site_analytics_visits (
          id BIGSERIAL PRIMARY KEY,
          visitor_id UUID NOT NULL REFERENCES public.site_analytics_visitors(visitor_id) ON DELETE CASCADE,
          visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS site_analytics_visits_visited_at_idx
        ON public.site_analytics_visits (visited_at DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS site_analytics_visits_visitor_time_idx
        ON public.site_analytics_visits (visitor_id, visited_at DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS site_analytics_visitors_last_seen_idx
        ON public.site_analytics_visitors (last_seen_at DESC)
      `);
    })().catch(error => {
      analyticsSchemaPromise = null;
      throw error;
    });
  }

  return analyticsSchemaPromise;
}

function readAnalyticsVisitorId(req) {
  const value = req.body?.visitorId;
  if (typeof value !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function requireSiteStatsAdmin(req, res, next) {
  const expectedKey = process.env.SITE_STATS_ADMIN_KEY || "";
  if (Buffer.byteLength(expectedKey, "utf8") < 32) {
    return res.status(503).json({
      error: "The private stats dashboard is not configured. Add SITE_STATS_ADMIN_KEY in Render using a private key at least 32 characters long."
    });
  }

  const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: "Enter your website stats access key." });
  }

  const provided = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedKey, "utf8");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return res.status(401).json({ error: "That access key is not correct." });
  }

  next();
}

app.post("/api/analytics/visit", async (req, res) => {
  if (!pool) {
    return res.status(503).json({ error: "Website analytics needs the existing DATABASE_URL setting in Render." });
  }

  const visitorId = readAnalyticsVisitorId(req);
  if (!visitorId) return res.status(400).json({ error: "Invalid visitor ID." });

  try {
    await ensureAnalyticsSchema();
    await pool.query(`
      WITH previous_visit AS (
        SELECT last_visit_at
        FROM public.site_analytics_visitors
        WHERE visitor_id = $1::uuid
      ), saved_visitor AS (
        INSERT INTO public.site_analytics_visitors
          (visitor_id, first_seen_at, last_seen_at, last_visit_at)
        VALUES ($1::uuid, NOW(), NOW(), NOW())
        ON CONFLICT (visitor_id) DO UPDATE SET
          last_seen_at = NOW(),
          last_visit_at = CASE
            WHEN public.site_analytics_visitors.last_visit_at < NOW() - INTERVAL '30 minutes'
              THEN NOW()
            ELSE public.site_analytics_visitors.last_visit_at
          END
        RETURNING visitor_id
      )
      INSERT INTO public.site_analytics_visits (visitor_id, visited_at)
      SELECT saved_visitor.visitor_id, NOW()
      FROM saved_visitor
      WHERE NOT EXISTS (
        SELECT 1 FROM previous_visit
        WHERE last_visit_at >= NOW() - INTERVAL '30 minutes'
      )
    `, [visitorId]);
    return res.status(204).end();
  } catch (error) {
    console.error("[analytics] Could not record website visit:", error.message);
    return res.status(503).json({ error: "Website analytics could not save this visit." });
  }
});

app.post("/api/analytics/heartbeat", async (req, res) => {
  if (!pool) {
    return res.status(503).json({ error: "Website analytics needs the existing DATABASE_URL setting in Render." });
  }

  const visitorId = readAnalyticsVisitorId(req);
  if (!visitorId) return res.status(400).json({ error: "Invalid visitor ID." });

  try {
    await ensureAnalyticsSchema();
    await pool.query(`
      UPDATE public.site_analytics_visitors
      SET last_seen_at = NOW()
      WHERE visitor_id = $1::uuid
    `, [visitorId]);
    return res.status(204).end();
  } catch (error) {
    console.error("[analytics] Could not update visitor heartbeat:", error.message);
    return res.status(503).json({ error: "Website analytics could not update online visitors." });
  }
});

app.get("/api/analytics/stats", requireSiteStatsAdmin, async (req, res) => {
  if (!pool) {
    return res.status(503).json({ error: "Website analytics needs the existing DATABASE_URL setting in Render." });
  }

  try {
    await ensureAnalyticsSchema();
    const [periods, online, totals] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(DISTINCT visitor_id) FILTER (WHERE visited_at >= NOW() - INTERVAL '24 hours') AS unique_24h,
          COUNT(*) FILTER (WHERE visited_at >= NOW() - INTERVAL '24 hours') AS visits_24h,
          COUNT(DISTINCT visitor_id) FILTER (
            WHERE visited_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago')
          ) AS unique_today,
          COUNT(*) FILTER (
            WHERE visited_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago')
          ) AS visits_today,
          COUNT(DISTINCT visitor_id) FILTER (WHERE visited_at >= NOW() - INTERVAL '7 days') AS unique_7d,
          COUNT(*) FILTER (WHERE visited_at >= NOW() - INTERVAL '7 days') AS visits_7d,
          COUNT(DISTINCT visitor_id) FILTER (WHERE visited_at >= NOW() - INTERVAL '30 days') AS unique_30d,
          COUNT(*) FILTER (WHERE visited_at >= NOW() - INTERVAL '30 days') AS visits_30d
        FROM public.site_analytics_visits
      `),
      pool.query(`
        SELECT COUNT(DISTINCT visitor_id) AS online_now
        FROM public.site_analytics_visitors
        WHERE last_seen_at >= NOW() - INTERVAL '2 minutes'
      `),
      pool.query(`
        SELECT
          (SELECT COUNT(*) FROM public.site_analytics_visitors) AS unique_all_time,
          (SELECT COUNT(*) FROM public.site_analytics_visits) AS visits_all_time
      `)
    ]);

    const p = periods.rows[0] || {};
    const o = online.rows[0] || {};
    const t = totals.rows[0] || {};
    const number = value => Number(value || 0);

    return res.json({
      onlineNow: number(o.online_now),
      last24Hours: { uniqueVisitors: number(p.unique_24h), visits: number(p.visits_24h) },
      today: { uniqueVisitors: number(p.unique_today), visits: number(p.visits_today) },
      last7Days: { uniqueVisitors: number(p.unique_7d), visits: number(p.visits_7d) },
      last30Days: { uniqueVisitors: number(p.unique_30d), visits: number(p.visits_30d) },
      allTime: { uniqueVisitors: number(t.unique_all_time), visits: number(t.visits_all_time) },
      onlineWindowMinutes: 2,
      todayTimeZone: "America/Chicago",
      refreshedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("[analytics] Could not load website statistics:", error.message);
    return res.status(500).json({ error: "Could not load website statistics." });
  }
});

// Cloud Franchise saves are private to the authenticated Neon account.
// The full save is JSONB so future Franchise features can be stored without
// repeated schema migrations. The server never trusts a client-supplied user ID.
let franchiseSaveSchemaPromise = null;

function ensureFranchiseSaveSchema() {
  if (!pool) return Promise.reject(new Error("DATABASE_URL is not configured."));
  if (!franchiseSaveSchemaPromise) {
    franchiseSaveSchemaPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS public.franchise_saves (
        user_id TEXT PRIMARY KEY,
        save_data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).catch(error => {
      franchiseSaveSchemaPromise = null;
      throw error;
    });
  }
  return franchiseSaveSchemaPromise;
}

function validateFranchiseSavePayload(save) {
  if (!save || typeof save !== "object" || Array.isArray(save)) return false;
  if (typeof save.teamId !== "string" || !save.teamId.trim()) return false;
  if (!save.rosters || typeof save.rosters !== "object" || Array.isArray(save.rosters)) return false;
  if (!Array.isArray(save.schedule)) return false;
  return true;
}

app.get("/api/franchise-save", requireAccountAuth, async (req, res) => {
  try {
    await ensureFranchiseSaveSchema();
    const result = await pool.query(
      `SELECT save_data, updated_at
       FROM public.franchise_saves
       WHERE user_id = $1`,
      [req.accountUserId]
    );
    if (!result.rows.length) return res.json({ save: null, updatedAt: null });
    return res.json({
      save: result.rows[0].save_data,
      updatedAt: result.rows[0].updated_at
    });
  } catch (error) {
    console.error("[franchise] Could not load cloud save:", error.message);
    return res.status(500).json({ error: "Could not load your Franchise cloud save." });
  }
});

app.put("/api/franchise-save", requireAccountAuth, async (req, res) => {
  const save = req.body?.save;
  if (!validateFranchiseSavePayload(save)) {
    return res.status(400).json({ error: "The Franchise save data is incomplete or invalid." });
  }

  let serialized;
  try {
    serialized = JSON.stringify(save);
  } catch (error) {
    return res.status(400).json({ error: "The Franchise save could not be read." });
  }
  if (Buffer.byteLength(serialized, "utf8") > 5 * 1024 * 1024) {
    return res.status(413).json({ error: "This Franchise save is too large to sync." });
  }

  try {
    await ensureFranchiseSaveSchema();
    const result = await pool.query(
      `INSERT INTO public.franchise_saves (user_id, save_data)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET
         save_data = EXCLUDED.save_data,
         updated_at = NOW()
       RETURNING updated_at`,
      [req.accountUserId, serialized]
    );
    return res.json({ success: true, updatedAt: result.rows[0]?.updated_at || new Date().toISOString() });
  } catch (error) {
    console.error("[franchise] Could not save cloud Franchise:", error.message);
    return res.status(500).json({ error: "Could not save your Franchise to the cloud. Your browser save is still available." });
  }
});

app.get("/api/profile", requireAccountAuth, async (req, res) => {
  try {
    const userResult = await pool.query(
      'SELECT name FROM neon_auth."user" WHERE id = $1',
      [req.accountUserId]
    );
    const accountName = cleanChatName(userResult.rows[0]?.name) || "Player";

    await pool.query(
      `INSERT INTO public.player_profiles (user_id, display_name)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [req.accountUserId, accountName]
    );

    const result = await pool.query(
      `SELECT display_name, appearance, games_played, wins, losses, ties,
              tackles, catches, receiving_yards, passing_yards,
              defensive_interceptions, passing_interceptions,
              passing_touchdowns, receiving_touchdowns
       FROM public.player_profiles
       WHERE user_id = $1`,
      [req.accountUserId]
    );

    return res.json({ profile: result.rows[0] });
  } catch (error) {
    console.error("[account] Could not load profile:", error.message);
    return res.status(500).json({ error: "Could not load your player profile." });
  }
});

app.put("/api/profile", requireAccountAuth, async (req, res) => {
  try {
    const displayName = cleanChatName(req.body?.displayName) || "Player";
    const appearance = sanitizeAppearance(req.body?.appearance);

    const result = await pool.query(
      `INSERT INTO public.player_profiles (user_id, display_name, appearance)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         appearance = EXCLUDED.appearance,
         updated_at = NOW()
       RETURNING display_name, appearance, games_played, wins, losses, ties,
                 tackles, catches, receiving_yards, passing_yards,
                 defensive_interceptions, passing_interceptions,
                 passing_touchdowns, receiving_touchdowns`,
      [req.accountUserId, displayName, JSON.stringify(appearance)]
    );

    return res.json({ profile: result.rows[0] });
  } catch (error) {
    console.error("[account] Could not save profile:", error.message);
    return res.status(500).json({ error: "Could not save your player profile." });
  }
});

// Verify a signed-in player when Socket.IO connects. Guests remain allowed.
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    socket.data.accountUserId = null;
    return next();
  }

  try {
    socket.data.accountUserId = await verifyNeonAuthToken(token);
    next();
  } catch (error) {
    next(new Error("Your account sign-in expired. Refresh the page and sign in again."));
  }
});

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 5;

const TACKLE_DISTANCE = 34;
const CATCH_DISTANCE = 30;
const INTERCEPTION_DISTANCE = 25;

const BALL_SPEED = 8.5;
const BULLET_SPEED = 17;
const BALL_UPDATE_RATE = 40;
const MAX_FLIGHT_TIME = 5000;
const QB_CLOCK_SECONDS = 10;

const FIELD_START = 100;
const FIELD_END = 800;
const FIELD_MIN_X = FIELD_START - 85;
const FIELD_MAX_X = FIELD_END + 85;
const PIXELS_PER_YARD = (FIELD_END - FIELD_START) / 80;
const MIDFIELD = (FIELD_START + FIELD_END) / 2;
const QB_OFFSET = 55;
const QB_LINE_GAP = 14;

const AI_WR_SPEED = 6.2;
// Keep the receiver's pass adjustment close to normal running speed so a
// deep throw does not give him an extra burst that the defender cannot match.
const AI_WR_PASS_TARGET_SPEED = 6.4;
const AI_WR_CARRY_SPEED = 6.2;
// Base coverage values remain unchanged against human-controlled receivers.
const AI_CB_COVER_SPEED = 5.6;
const AI_CB_PASS_SPEED = 5.85;
// In AI-vs-AI matchups, corners play over the top and get a small speed edge.
// This specifically prevents automatic deep routes from becoming free wins.
const AI_CB_AI_WR_COVER_SPEED = 6.22;
const AI_CB_AI_WR_PASS_SPEED = 6.42;
const AI_CB_AI_WR_LEAD = 16;
const AI_CB_CARRY_CHASE_SPEED = 6.8;
const AI_CB_RETURN_SPEED = 5.5;
const AI_WR_RETURN_CHASE_SPEED = 6.35;
const AI_CB_REACTION_DELAY_MS = 150;
const INTERCEPTION_PAUSE_MS = 1800;
const TOUCHDOWN_POSSESSION_DELAY_MS = 3800;
const AI_QB_THROW_DELAY_MS = 2500;

const AI_ROUTES = [
  { name: "SHORT COMEBACK", points: [[45,0],[110,0],[155,0],[75,0]] },
  { name: "SHORT COMEBACK", points: [[45,-10],[105,-10],[150,-10],[70,-10]] },
  { name: "SHORT COMEBACK", points: [[45,10],[105,10],[150,10],[70,10]] },
  { name: "QUICK OUT", points: [[70,0],[125,0],[125,-75],[175,-75]] },
  { name: "QUICK OUT", points: [[70,0],[125,0],[125,75],[175,75]] },
  { name: "SLANT", points: [[75,0],[145,-45],[230,-90]] },
  { name: "SLANT", points: [[75,0],[145,45],[230,90]] },
  { name: "CROSSING ROUTE", points: [[100,0],[190,0],[260,70],[350,70],[430,70]] },
  { name: "CROSSING ROUTE", points: [[100,0],[190,0],[260,-70],[350,-70],[430,-70]] },
  { name: "POST", points: [[100,0],[200,0],[280,-65],[400,-100],[500,-100]] },
  { name: "POST", points: [[100,0],[200,0],[280,65],[400,100],[500,100]] },
  { name: "CORNER", points: [[100,0],[200,0],[280,-85],[420,-135],[520,-135]] },
  { name: "CORNER", points: [[100,0],[200,0],[280,85],[420,135],[520,135]] },
  { name: "DEEP GO", points: [[100,0],[220,0],[340,0],[460,0],[580,0],[680,0]] },
  { name: "DEEP SLANT", points: [[90,0],[190,-35],[300,-85],[420,-120],[540,-120]] },
  { name: "DEEP SLANT", points: [[90,0],[190,35],[300,85],[420,120],[540,120]] },
  { name: "DEEP CROSS", points: [[100,0],[200,0],[300,65],[410,65],[520,65],[620,65]] },
  { name: "DEEP CROSS", points: [[100,0],[200,0],[300,-65],[410,-65],[520,-65],[620,-65]] }
];

// Allowed appearance selections.
// Each outfit has exactly two matching pants choices.
const OUTFIT_PANTS = {
  "plain-white": ["blue-jeans", "black-joggers"],
  "plain-black": ["blue-jeans", "khaki-pants"],
  "graphic-gridiron": ["blue-jeans", "athletic-shorts"],
  "graphic-touchdown": ["black-joggers", "gray-athletic-shorts"],
  "suit": ["matching-suit-pants", "charcoal-dress-pants"],
  "basketball": ["purple-basketball-shorts", "black-basketball-shorts"],
  "beach": ["blue-board-shorts", "red-board-shorts"],
  "football-a": ["white-football-pants", "blue-football-pants"],
  "football-b": ["white-football-pants", "black-football-pants"],
  "varsity": ["gray-joggers", "blue-jeans"]
};

const VALID_HAIR_COLORS = new Set([
  "blonde", "brown", "black", "ginger"
]);

const VALID_HAIR_LENGTHS = new Set([
  "short", "medium", "long"
]);
const VALID_HAIR_STYLES = new Set(["short", "fade", "curly", "medium", "long"]);
const VALID_FACE_SHAPES = new Set(["oval", "round", "square", "wide"]);

const VALID_SKIN_TONES = new Set([
  "porcelain", "light", "medium", "olive", "brown", "deep"
]);

const VALID_HATS = new Set([
  "none", "baseball", "backwards", "beanie", "bucket", "cowboy"
]);

function defaultAppearance() {
  return {
    hairColor: "brown",
    hairLength: "short",
    hairStyle: "short",
    faceShape: "oval",
    skinTone: "light",
    hat: "none",
    shirt: "plain-white",
    pants: "blue-jeans"
  };
}

function sanitizeAppearance(raw) {
  raw = raw && typeof raw === "object" ? raw : {};

  const hairColor = VALID_HAIR_COLORS.has(raw.hairColor)
    ? raw.hairColor
    : "brown";

  const hairLength = VALID_HAIR_LENGTHS.has(raw.hairLength)
    ? raw.hairLength
    : "short";
  const hairStyle = VALID_HAIR_STYLES.has(raw.hairStyle) ? raw.hairStyle : hairLength;
  const faceShape = VALID_FACE_SHAPES.has(raw.faceShape) ? raw.faceShape : "oval";

  const skinTone = VALID_SKIN_TONES.has(raw.skinTone)
    ? raw.skinTone
    : "light";

  const hat = VALID_HATS.has(raw.hat)
    ? raw.hat
    : "none";

  const shirt = Object.prototype.hasOwnProperty.call(
    OUTFIT_PANTS,
    raw.shirt
  )
    ? raw.shirt
    : "plain-white";

  const validPants = OUTFIT_PANTS[shirt];

  const pants = validPants.includes(raw.pants)
    ? raw.pants
    : validPants[0];

  return {
    hairColor,
    hairLength,
    hairStyle,
    faceShape,
    skinTone,
    hat,
    shirt,
    pants
  };
}

const rooms = {};

function makeRoomCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function getRoom(code) {
  return rooms[String(code || "").toUpperCase()];
}

function otherTeam(team) {
  return team === "A" ? "B" : "A";
}

function franchisePhysicalTeam(team, room = null) {
  const flipped = Boolean(
    (room?.franchiseMode && room.franchiseFlipField) ||
    (room?.careerMode && room.careerFlipField)
  );
  return flipped ? otherTeam(team) : team;
}

function getDirection(team, room = null) {
  return franchisePhysicalTeam(team, room) === "A" ? 1 : -1;
}

function getOwnEnd(team, room = null) {
  return getDirection(team, room) === 1 ? FIELD_START : FIELD_END;
}

function getOwnTen(team, room = null) {
  return getOwnEnd(team, room) + getDirection(team, room) * 10 * PIXELS_PER_YARD;
}

function getTargetEnd(team, room = null) {
  return getDirection(team, room) === 1 ? FIELD_END : FIELD_START;
}

function hasReachedMidfield(team, spot, room = null) {
  return getDirection(team, room) === 1 ? spot >= MIDFIELD : spot <= MIDFIELD;
}

function getDistanceToTargetYards(team, spot, room = null) {
  return Math.max(
    0,
    Math.abs(getTargetEnd(team, room) - spot) / PIXELS_PER_YARD
  );
}

function getPlayer(room, id) {
  if (!room || !id) return null;
  if (room.players[id]) return room.players[id];
  if (room.aiPlayers[id]) return room.aiPlayers[id];
  if (room.autoQB && room.autoQB.id === id) return room.autoQB;
  return null;
}

function getFranchiseControlOptions(room) {
  if (!room?.franchiseMode || !room.franchiseFullTeamMode) return [];
  const options = [];
  const add = (player, role) => {
    if (!player || player.team !== "A" || !role || options.some(item => item.id === player.id)) return;
    options.push({ id: player.id, name: getPlayerStatName(room, player.id), role, team: "A" });
  };

  syncRoles(room);
  if (room.interceptionReturn) {
    const returner = getPlayer(room, room.ballCarrier);
    if (returner?.team === "A") add(returner, "wr");
    return options;
  }

  if (room.possessionTeam === "A") {
    const quarterback = getQB(room);
    if (quarterback?.team === "A") add(quarterback, "qb");
    // Offensive control includes QB, RB, WRs, and TE. Offensive linemen
    // always remain AI-controlled so they can maintain pass protection.
    for (const receiver of getReceivers(room)) {
      if (receiver.team === "A") add(receiver, receiver.position || "WR");
    }
  } else {
    for (const defender of getAIDefenders(room, "A")) add(defender, defender.position || "DEF");
  }
  return options;
}

function ensureFranchiseControlledPlayer(room) {
  if (!room?.franchiseFullTeamMode) return null;
  const options = getFranchiseControlOptions(room);
  if (!options.length) {
    room.franchiseControlledPlayerId = null;
    return null;
  }
  if (!options.some(item => item.id === room.franchiseControlledPlayerId)) {
    room.franchiseControlledPlayerId = options[0].id;
  }
  return getPlayer(room, room.franchiseControlledPlayerId);
}

function getFranchiseCrowdState(room) {
  if (!room?.franchiseMode) return null;
  const presentation = room.franchisePresentation || {};
  const homeTeam = presentation.homeTeam === "B" ? "B" : "A";
  const fanbase = Math.max(25, Math.min(99, Number(presentation.fanbase) || 65));
  const opponentFanbase = Math.max(55, Math.min(92, Number(presentation.opponentFanbase) || 74));
  const base = homeTeam === "A" ? fanbase : opponentFanbase;
  const closeLateGame = room.quarter >= 4 && Math.abs((room.teamAScore || 0) - (room.teamBScore || 0)) <= 8 ? 10 : 0;
  const criticalDown = room.down === 4 ? 11 : room.down === 3 ? 7 : 0;
  const redZone = Number.isFinite(Number(room.lineOfScrimmage)) &&
    Math.abs(getTargetEnd(room.possessionTeam, room) - Number(room.lineOfScrimmage)) <= PIXELS_PER_YARD * 20 ? 3 : 0;
  const specialEvent = ["thanksgiving", "christmas", "playoff", "superbowl"].includes(String(presentation.event || "")) ? 6 : 0;
  const energy = Math.max(30, Math.min(99, Math.round(base * 0.78 + criticalDown + closeLateGame + redZone + specialEvent)));
  const awayOffense = room.possessionTeam !== homeTeam;
  const disruption = Boolean(awayOffense && !room.interceptionReturn && energy >= 88 && (room.down >= 3 || closeLateGame > 0));
  const label = energy >= 88 ? "DEAFENING" : energy >= 76 ? "LOUD" : energy >= 60 ? "BUILDING" : "STEADY";
  return { energy, label, homeTeam, awayOffense, disruption, event: presentation.event || "" };
}

function cleanChatName(value) {
  return String(value || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 16);
}

// Franchise roster names must match the browser save exactly so player ratings
// and postgame stats can be attached to the correct player. Chat names retain
// their shorter display limit independently.
function cleanFranchiseRosterPlayerName(value) {
  return String(value || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

function sanitizeFranchiseRosterNames(raw) {
  if (!raw || typeof raw !== "object") return null;
  const result = {};
  for (const team of ["A", "B"]) {
    const source = raw[team];
    if (!source || typeof source !== "object") return null;
    const qb = cleanFranchiseRosterPlayerName(source.qb);
    const rb = cleanFranchiseRosterPlayerName(source.rb) || generatedFullTeamPlayerName(team, "RB", 1);
    const wr = Array.isArray(source.wr) ? source.wr.map(cleanFranchiseRosterPlayerName).filter(Boolean).slice(0, 2) : [];
    const cb = Array.isArray(source.cb) ? source.cb.map(cleanFranchiseRosterPlayerName).filter(Boolean).slice(0, 2) : [];
    const te = cleanFranchiseRosterPlayerName(source.te) || generatedFullTeamPlayerName(team, "TE", 1);
    const ol = Array.isArray(source.ol) ? source.ol.map(cleanFranchiseRosterPlayerName).filter(Boolean).slice(0, 2) : [];
    const dl = Array.isArray(source.dl) ? source.dl.map(cleanFranchiseRosterPlayerName).filter(Boolean).slice(0, 2) : [];
    const lb = Array.isArray(source.lb) ? source.lb.map(cleanFranchiseRosterPlayerName).filter(Boolean).slice(0, 2) : [];
    const safety = cleanFranchiseRosterPlayerName(source.s) || generatedFullTeamPlayerName(team, "S", 1);
    while (ol.length < 2) ol.push(generatedFullTeamPlayerName(team, "OL", ol.length + 1));
    while (dl.length < 2) dl.push(generatedFullTeamPlayerName(team, "DL", dl.length + 1));
    while (lb.length < 2) lb.push(generatedFullTeamPlayerName(team, "LB", lb.length + 1));
    if (!qb || wr.length !== 2 || cb.length !== 2) return null;
    result[team] = { qb, rb, wr, te, ol, dl, lb, cb, s: safety };
  }
  return result;
}

function sanitizeFranchiseCustomPlaybook(raw) {
  if (!Array.isArray(raw)) return [];
  const allowedSlots = new Set(["WR1", "WR2", "TE", "RB"]);
  const result = [];
  for (const source of raw.slice(-30)) {
    if (!source || typeof source !== "object") continue;
    const id = String(source.id || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100);
    const name = cleanChatName(source.name).slice(0, 24);
    if (!id || !name || !source.drawnRoutes || typeof source.drawnRoutes !== "object") continue;
    const drawnRoutes = {};
    for (const [slot, rawPoints] of Object.entries(source.drawnRoutes)) {
      if (!allowedSlots.has(slot) || !Array.isArray(rawPoints)) continue;
      const points = rawPoints.slice(0, 100).map(point => ({
        x: Number(point?.x),
        y: Number(point?.y)
      })).filter(point => Number.isFinite(point.x) && Number.isFinite(point.y)
        && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1);
      if (points.length >= 2) drawnRoutes[slot] = points;
    }
    if (!Object.keys(drawnRoutes).length) continue;
    result.push({
      id,
      name,
      formation: "GRIDIRON 7v7",
      drawnRoutes,
      wr1: String(source.wr1 || "slant").slice(0, 20),
      wr2: String(source.wr2 || "go").slice(0, 20)
    });
  }
  return result;
}

const FRANCHISE_STYLE_IDS = {
  QB: {
    archetypes: new Set(["pocket-passer", "gunslinger", "field-general", "precision-passer"]),
    abilityByArchetype: { "pocket-passer": "pocket-poise", gunslinger: "cannon-arm", "field-general": "field-vision", "precision-passer": "pinpoint" }
  },
  WR: {
    archetypes: new Set(["deep-threat", "route-technician", "possession-receiver", "physical-receiver"]),
    abilityByArchetype: { "deep-threat": "takeoff", "route-technician": "quick-cuts", "possession-receiver": "sure-hands", "physical-receiver": "box-out" }
  },
  CB: {
    archetypes: new Set(["shutdown-corner", "ball-hawk", "press-specialist", "zone-specialist"]),
    abilityByArchetype: { "shutdown-corner": "mirror-match", "ball-hawk": "ball-hawk", "press-specialist": "press-jam", "zone-specialist": "zone-eyes" }
  }
};

function sanitizePlayerStyleFields(source, position) {
  const allowed = FRANCHISE_STYLE_IDS[position];
  if (!allowed) return {};
  let archetypeId = allowed.archetypes.has(String(source?.archetypeId || "")) ? String(source.archetypeId) : "";
  // Ability IDs are never accepted independently: the chosen archetype defines
  // its one matching ability, preventing mismatched client payloads.
  if (!archetypeId) {
    const requestedAbility = String(source?.signatureAbilityId || "");
    archetypeId = Object.keys(allowed.abilityByArchetype).find(id => allowed.abilityByArchetype[id] === requestedAbility) || "";
  }
  if (!archetypeId) return {};
  return { archetypeId, signatureAbilityId: allowed.abilityByArchetype[archetypeId] };
}

function sanitizeFranchisePlayerRatings(raw, rosterNames) {
  if (!raw || typeof raw !== "object" || !rosterNames) return {};
  // Franchise roster names use a 24-character limit. Normalize incoming ratings
  // keys the same way so long saved names still match their in-game players.
  const ratingsByCleanName = {};
  for (const [rawName, value] of Object.entries(raw)) {
    const cleanName = cleanFranchiseRosterPlayerName(rawName);
    if (cleanName && value && typeof value === "object") {
      ratingsByCleanName[cleanName] = value;
    }
  }
  const validPositions = {};
  for (const team of ["A", "B"]) {
    const roster = rosterNames[team];
    if (!roster) continue;
    if (roster.qb) validPositions[roster.qb] = "QB";
    if (roster.rb) validPositions[roster.rb] = "RB";
    for (const name of roster.wr || []) validPositions[name] = "WR";
    if (roster.te) validPositions[roster.te] = "TE";
    for (const name of roster.ol || []) validPositions[name] = "OL";
    for (const name of roster.dl || []) validPositions[name] = "DL";
    for (const name of roster.lb || []) validPositions[name] = "LB";
    for (const name of roster.cb || []) validPositions[name] = "CB";
    if (roster.s) validPositions[roster.s] = "S";
  }
  const statKeys = {
    QB: ["throwPower", "accuracy", "awareness"],
    RB: ["speed", "carrying", "breakTackle", "vision", "catching", "blocking", "passProtection", "strength", "awareness"],
    WR: ["speed", "catching", "routeRunning", "release"],
    TE: ["speed", "catching", "routeRunning", "blocking", "strength", "awareness"],
    OL: ["runBlocking", "passBlocking", "strength", "awareness"],
    DL: ["speed", "strength", "passRush", "blockShedding", "tackling", "awareness"],
    LB: ["speed", "tackling", "coverage", "blockShedding", "strength", "awareness"],
    CB: ["speed", "coverage", "reaction", "ballSkills"],
    S: ["speed", "tackling", "coverage", "reaction", "ballSkills", "awareness"]
  };
  const result = {};
  for (const [name, position] of Object.entries(validPositions)) {
    const source = ratingsByCleanName[name];
    if (!source || typeof source !== "object") continue;
    const ratings = {};
    for (const key of statKeys[position]) {
      const value = Number(source[key]);
      ratings[key] = Number.isFinite(value) ? Math.max(40, Math.min(99, value)) : 80;
    }
    result[name] = { position, ...ratings, overall: getRatingAverage(ratings, statKeys[position], 80), ...sanitizePlayerStyleFields(source, position) };
  }
  return result;
}

function getFranchisePlayerRatings(room, player) {
  if (!room || !player) return null;
  const name = getPlayerStatName(room, player.id);
  return room.franchisePlayerRatings?.[name] ||
    player.franchiseRatings ||
    (room.careerMode && player.isCareerPlayer ? room.careerPlayerRatings || null : null);
}

function getPlayerRating(room, player, key, fallback = 80) {
  const ratings = getFranchisePlayerRatings(room, player) || {};
  let value = Number(ratings[key]);
  const position = String(player?.position || "").toUpperCase();
  // Franchise OLs store separate run/pass grades. Bridge older generic
  // gameplay lookups to the correct saved rating so development matters.
  if (!Number.isFinite(value) && position === "OL") {
    if (key === "blocking") value = Number(room?.ballCarrierType === "run" ? ratings.runBlocking : ratings.passBlocking);
    else if (key === "passProtection") value = Number(ratings.passBlocking);
  }
  if (!Number.isFinite(value)) value = fallback;

  // Saved scouting plans are small tactical edges, not automatic wins.
  // They affect the selected team only while the relevant side is playing.
  if (room?.franchiseMode && player?.team === "A") {
    const plan = room.franchiseGamePlan || {};
    const focus = String(plan.offenseFocus || "balanced");
    const defenseFocus = String(plan.defenseFocus || "balanced");
    if (room.possessionTeam === "A") {
      if (focus === "establish-run" && position === "RB" && ["vision", "carrying", "breakTackle"].includes(key)) value += 2;
      if (focus === "establish-run" && position === "OL" && ["blocking", "runBlocking"].includes(key)) value += 2;
      if (focus === "quick-game" && position === "QB" && key === "accuracy") value += 2;
      if (["quick-game", "attack-secondary"].includes(focus) && ["WR", "TE"].includes(position) && ["routeRunning", "release"].includes(key)) value += 2;
      if (focus === "attack-deep" && position === "QB" && key === "throwPower") value += 2;
      if (focus === "attack-deep" && ["WR", "TE"].includes(position) && key === "speed") value += 1;
    } else {
      if (defenseFocus === "bracket-wr1" && ["CB", "S"].includes(position) && key === "coverage") value += 2;
      if (defenseFocus === "contain-qb" && ["LB", "DL"].includes(position) && ["awareness", "tackling"].includes(key)) value += 2;
      if (defenseFocus === "pressure-qb" && ["DL", "LB"].includes(position) && key === "passRush") value += 2;
      if (defenseFocus === "stop-run" && ["LB", "DL"].includes(position) && ["tackling", "strength"].includes(key)) value += 2;
    }
  }
  return Math.max(40, Math.min(99, value));
}

function getRatingAverage(ratings, keys, fallback = 80) {
  const values = keys.map(key => Number(ratings?.[key])).filter(Number.isFinite);
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : fallback;
}

function clampGameplay(value, low, high) {
  return Math.max(low, Math.min(high, Number(value) || 0));
}

function getRatedSpeedMultiplier(room, player) {
  const ratings = getFranchisePlayerRatings(room, player);
  if (!ratings) return 1;
  const speed = getPlayerRating(room, player, "speed", 80);
  const position = String(player.position || "").toUpperCase();
  const overall = Number.isFinite(Number(ratings.overall))
    ? Number(ratings.overall)
    : getRatingAverage(ratings, Object.keys(ratings).filter(key => key !== "position"), 80);
  // Speed matters, but it must not overwhelm route running, catching,
  // pursuit angles, tackling, blocking, or the other player's ratings.
  const effectiveSpeed = speed * 0.70 + overall * 0.30;
  const routeBonus = position === "RB"
    ? (getPlayerRating(room, player, "vision", 80) - 80) * 0.00006
    : ["WR", "TE"].includes(position)
      ? (getPlayerRating(room, player, "routeRunning", 80) - 80) * 0.00007
      : 0;
  const abilityBonus = ratings.signatureAbilityId === "takeoff" ? 0.006 : ratings.signatureAbilityId === "quick-cuts" ? 0.003 : 0;
  return clampGameplay(1 + (effectiveSpeed - 80) * 0.00082 + routeBonus + abilityBonus, 0.965, 1.035);
}

function getCoverageSpeedMultiplier(room, player, phase = "coverage") {
  const ratings = getFranchisePlayerRatings(room, player);
  if (!ratings) return 1;
  const reaction = Number(ratings.reaction) || 80;
  const skill = phase === "pass"
    ? reaction * 0.62 + (Number(ratings.ballSkills) || 80) * 0.38
    : reaction * 0.48 + (Number(ratings.coverage) || 80) * 0.52;
  const overall = Number.isFinite(Number(ratings.overall))
    ? Number(ratings.overall)
    : getRatingAverage(ratings, Object.keys(ratings).filter(key => key !== "position"), 80);
  const effectiveSkill = skill * 0.88 + overall * 0.12;
  const nearLine = Number.isFinite(Number(player.x)) && Number.isFinite(Number(room.lineOfScrimmage))
    && Math.abs(Number(player.x) - Number(room.lineOfScrimmage)) <= 58;
  const abilityBonus = ratings?.signatureAbilityId === "mirror-match" ? 0.012
    : ratings?.signatureAbilityId === "press-jam" && phase === "coverage" && nearLine ? 0.016
    : ratings?.signatureAbilityId === "zone-eyes" ? 0.01 : 0;
  return clampGameplay(1 + (effectiveSkill - 80) * 0.00125 + abilityBonus, 0.91, 1.075);
}

function getAIReactionDelay(room) {
  const corners = getAICornerbacks(room);
  const rated = corners.map(player => getFranchisePlayerRatings(room, player)?.reaction).filter(Number.isFinite);
  if (!rated.length) return AI_CB_REACTION_DELAY_MS;
  const average = rated.reduce((sum, value) => sum + value, 0) / rated.length;
  return clampGameplay(150 - (average - 80) * 2.2, 105, 205);
}

function assignChatName(room, socket, requestedName) {
  let name = cleanChatName(requestedName);

  if (!name) {
    name = "Player " + room.nextChatNumber;
    room.nextChatNumber++;
  }

  room.chatNames[socket.id] = name;
  socket.emit("lobbyChatName", name);
}

function isClassic(room) {
  return room.gameMode === "classic";
}

function getEffectiveRole(room, player) {
  // The interceptor becomes the ball carrier, whether human or AI.
  if (
    room.interceptionReturn &&
    player.id === room.ballCarrier
  ) {
    return "wr";
  }

  // AI players must change roles when possession changes. In particular,
  // an AI cornerback who makes an interception temporarily becomes the
  // returner, but must become a cornerback again on later defensive plays.
  if (player.isAI) {
    if (["receiver", "runningBack", "tightEnd"].includes(player.aiType)) {
      return player.team === room.possessionTeam ? "wr" : "cb";
    }

    if (player.aiType === "offensiveLine") {
      return player.team === room.possessionTeam ? "blocker" : "inactive";
    }

    if (["cornerback", "safety", "linebacker", "defensiveLine"].includes(player.aiType)) {
      return player.team === room.possessionTeam ? "wr" : "cb";
    }

    return player.role;
  }

  // The franchise Full Team quarterback is the server-managed AUTO_QB object.
  // It must remain a real QB when the user switches to another offensive player,
  // and it must become controllable/throwable when the user switches back to it.
  if (player.isAutomatic || player.id === room.autoQB?.id || /^AUTO_QB(?:_[AB])?$/.test(String(player.id || ""))) {
    return player.team === room.possessionTeam ? "qb" : "inactive";
  }

  if (player.offensiveRole === "alltimeqb") {
    return "qb";
  }

  // Player Career controls one position for the user's drafted pro. QB and WR
  // careers are active only on their team's offense; CB careers are active
  // only when their team is defending. During an interception return the
  // early ball-carrier rule above temporarily makes the player the returner.
  if (room.careerMode && player.isCareerPlayer) {
    const careerPosition = room.careerPlayerPosition || player.careerPosition;
    if (careerPosition === "CB") {
      return player.team === room.possessionTeam ? "inactive" : "cb";
    }
    if (player.team !== room.possessionTeam) return "inactive";
    return careerPosition === "QB" ? "qb" : "wr";
  }

  // During an interception return, keep a user-selected Franchise WR on
  // the field as a defender so they can chase the interceptor. Normally the
  // human avatar only fills the selected offense or defense role.
  if (
    room.franchiseMode &&
    player.team === "A" &&
    room.interceptionReturn &&
    room.interceptionOffense === "A" &&
    player.offensiveRole === "wr"
  ) {
    return "cb";
  }

  // Franchise control is selected independently for offense and defense.
  // The one human avatar is only active on the selected side outside of an
  // interception return; the opposite side is handled by the AI.
  if (room.franchiseMode && player.team === "A") {
    if (room.possessionTeam === "A") {
      return room.franchiseOffensePlayerRole || "inactive";
    }
    return room.franchiseDefensePlayerName ? "cb" : "inactive";
  }

  if (player.team === room.possessionTeam) {
    return player.offensiveRole;
  }

  return "cb";
}

function syncRoles(room) {
  if (room.autoQB) {
    if (room.franchiseMode) {
      room.autoQB.id = `AUTO_QB_${room.possessionTeam}`;
      room.autoQB.team = room.possessionTeam;
      room.autoQB.name = room.franchiseRosterNames?.[room.possessionTeam]?.qb || "AI Quarterback";
    } else {
      room.autoQB.id = "AUTO_QB";
      room.autoQB.team = room.possessionTeam;
      room.autoQB.name = "AI Quarterback";
    }
  }

  const allPlayers = [
    ...Object.values(room.players),
    ...Object.values(room.aiPlayers)
  ];

  for (const player of allPlayers) {
    player.role = getEffectiveRole(room, player);
  }
  if (room.autoQB) {
    room.autoQB.role = getEffectiveRole(room, room.autoQB);
    room.autoQB.position = "QB";
  }
}

function getOffensivePlayers(room) {
  return Object.values(room.players).filter(p =>
    p.offensiveRole === "alltimeqb" ||
    (p.team === room.possessionTeam && getEffectiveRole(room, p) !== "inactive")
  );
}

function getAIReceivers(room, team = room.possessionTeam) {
  const skillTypes = new Set(["receiver", "runningBack", "tightEnd"]);
  return Object.values(room.aiPlayers || {})
    .filter(player => skillTypes.has(player.aiType) && player.team === team)
    .sort((a, b) => (a.joinOrder || a.aiSlot || 1) - (b.joinOrder || b.aiSlot || 1));
}

function getAICornerbacks(room, team = otherTeam(room.possessionTeam)) {
  return Object.values(room.aiPlayers || {})
    .filter(player => player.aiType === "cornerback" && player.team === team)
    .sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
}

function getAIDefenders(room, team = otherTeam(room.possessionTeam)) {
  const types = new Set(["cornerback", "safety", "linebacker", "defensiveLine"]);
  return Object.values(room.aiPlayers || {})
    .filter(player => types.has(player.aiType) && player.team === team)
    .sort((a, b) => {
      const order = { cornerback: 0, safety: 1, linebacker: 2, defensiveLine: 3 };
      return (order[a.aiType] - order[b.aiType]) || (a.aiSlot || 1) - (b.aiSlot || 1);
    });
}

function getAIReceiver(room, team = room.possessionTeam, slot = 1) {
  const receivers = getAIReceivers(room, team);
  return receivers.find(receiver => Number(receiver.aiSlot || 1) === Number(slot)) || null;
}

function getAICornerback(room, team = otherTeam(room.possessionTeam)) {
  return getAICornerbacks(room, team)[0] || null;
}

function getActiveAIPlayers(room) {
  let active;
  if (room.interceptionReturn && room.franchiseFullTeamMode) {
    const originalOffense = room.interceptionOffense;
    const returnTeam = room.returningTeam;
    const originalOffensiveLine = Object.values(room.aiPlayers || {}).filter(player =>
      player.team === originalOffense && player.aiType === "offensiveLine"
    );
    active = [
      ...getAIReceivers(room, originalOffense),
      ...originalOffensiveLine,
      ...getAIDefenders(room, returnTeam)
    ];
  } else if (room.interceptionReturn) {
    active = [
      ...getAIReceivers(room, room.interceptionOffense),
      ...getAIDefenders(room, room.returningTeam)
    ];
  } else if (room.franchiseFullTeamMode) {
    const offensiveSkill = getAIReceivers(room, room.possessionTeam);
    const offensiveLine = Object.values(room.aiPlayers || {}).filter(player =>
      player.team === room.possessionTeam && player.aiType === "offensiveLine"
    );
    const defense = getAIDefenders(room, otherTeam(room.possessionTeam));
    active = [...offensiveSkill, ...offensiveLine, ...defense];
  } else {
    active = [
      ...getAIReceivers(room, room.possessionTeam),
      ...getAICornerbacks(room, otherTeam(room.possessionTeam))
    ];
  }

  return [...new Map(active.map(player => [player.id, player])).values()];
}

function getQB(room) {
  const allTimeQB = Object.values(room.players).find(
    p => p.offensiveRole === "alltimeqb"
  );

  if (allTimeQB) return allTimeQB;

  const qb = getOffensivePlayers(room).find(
    p => p.offensiveRole === "qb"
  );

  return qb || room.autoQB;
}

function hasHumanQB(room) {
  return Object.values(room.players).some(p =>
    p.offensiveRole === "alltimeqb" ||
    (p.team === room.possessionTeam && getEffectiveRole(room, p) === "qb")
  );
}

function getReceivers(room) {
  const humans = getOffensivePlayers(room).filter(
    p => getEffectiveRole(room, p) === "wr"
  );
  const ai = getAIReceivers(room);
  return [...humans, ...ai].sort(
    (a, b) => (a.joinOrder || a.aiSlot || 999) - (b.joinOrder || b.aiSlot || 999)
  );
}

function getDefenders(room) {
  const humans = Object.values(room.players).filter(
    p => p.team !== room.possessionTeam && getEffectiveRole(room, p) === "cb"
  );
  const ai = room.interceptionReturn
    ? getAIReceivers(room, room.interceptionOffense)
    : getAIDefenders(room);
  return [...humans, ...ai];
}

function allPlayersReady(room) {
  if (room.franchiseMode || room.careerMode) {
    // Franchise and Player Career rooms are preconfigured with one ready
    // human controller and AI teammates/opponents.
    return getReceivers(room).length > 0;
  }

  const players = Object.values(room.players);
  return players.length >= 1 &&
    players.length <= MAX_PLAYERS &&
    players.every(p => p.team && p.offensiveRole && p.ready) &&
    getReceivers(room).length > 0;
}

function canPlayerSeeRoute(room, viewer) {
  // Franchise has a single local user, even when they choose NONE for both
  // control positions. Show their team's pre-snap routes in that case too.
  if (room.franchiseMode && room.possessionTeam === "A") return true;
  if (!viewer) return false;

  return (
    viewer.team === room.possessionTeam ||
    viewer.offensiveRole === "alltimeqb"
  );
}

function getRoutePreview(room) {
  if (room.playEnded || room.hasCaughtBall) return [];

  const direction = getDirection(room.possessionTeam, room);
  return getAIReceivers(room).filter(receiver =>
    receiver.route && Array.isArray(receiver.route.points) && receiver.route.points.length
  ).map(receiver => {
    const points = [{ x: receiver.x, y: receiver.y }];
    const firstStep = receiver.routeStep || 0;

    for (let i = firstStep; i < receiver.route.points.length; i++) {
      const waypoint = receiver.route.points[i];
      points.push({
        x: Math.max(
          FIELD_MIN_X + 5,
          Math.min(FIELD_MAX_X - 5, receiver.routeStartX + direction * waypoint[0])
        ),
        y: Math.max(25, Math.min(475, receiver.routeStartY + waypoint[1]))
      });
    }

    return {
      id: receiver.id,
      name: receiver.route.name,
      points
    };
  }).filter(route => route.points.length >= 2);
}

// Defenders see the AI receiver, but never receive its route data.
function getVisiblePlayers(room, canSeeRoute) {
  // Attach each human player's saved lobby name to the player data sent
  // to everyone, so the field nameplates can display it.
  const humanPlayers = Object.values(room.players)
    .filter(p => getEffectiveRole(room, p) !== "inactive")
    .map(p => {
      const {
        accountUserId,
        franchiseOffenseSpeedMultiplier,
        franchiseDefenseSpeedMultiplier,
        ...visiblePlayer
      } = p;
      const displayName = room.franchiseMode
        ? getPlayerStatName(room, p.id)
        : (room.chatNames[p.id] || p.name || p.chatName || `Player ${p.joinOrder + 1}`);

      const activeRole = getEffectiveRole(room, p);
      const activeSpeedMultiplier = room.franchiseMode && p.team === "A"
        ? (activeRole === "cb" || (room.interceptionReturn && room.ballCarrier === p.id)
            ? p.franchiseDefenseSpeedMultiplier
            : p.franchiseOffenseSpeedMultiplier)
        : p.speedMultiplier;
      return {
        ...visiblePlayer,
        speedMultiplier: Math.max(0.88, Math.min(1.04, Number(activeSpeedMultiplier) || 1)),
        name: displayName,
        chatName: displayName,
        fieldLabel: displayName
      };
    });

  const aiPlayers = getActiveAIPlayers(room).map(p => {
    if (!["receiver", "runningBack", "tightEnd"].includes(p.aiType)) return { ...p };

    if (canSeeRoute) {
      return {
        ...p,
        routeName: p.route?.name || p.name
      };
    }

    const {
      route,
      routeStep,
      routeStartX,
      routeStartY,
      ...safePlayer
    } = p;

    return { ...safePlayer, routeName: null };
  });

  const players = [
    ...humanPlayers,
    ...aiPlayers
  ];

  if (!hasHumanQB(room) && (!room.hasCaughtBall || room.franchiseFullTeamMode)) {
    players.push({
      ...room.autoQB,
      id: room.autoQB.id,
      name: getPlayerStatName(room, room.autoQB.id),
      role: getEffectiveRole(room, room.autoQB),
      position: "QB",
      ready: true,
      isAutomatic: true,
      team: room.possessionTeam,
      appearance: defaultAppearance()
    });
  }

  return players;
}

function roomInfo(room, viewer = null) {
  syncRoles(room);
  if (viewer && room.franchiseFullTeamMode) ensureFranchiseControlledPlayer(room);
  const canSeeRoute = canPlayerSeeRoute(room, viewer);
  const crowd = getFranchiseCrowdState(room);
  const controlOptions = viewer && room.franchiseFullTeamMode ? getFranchiseControlOptions(room) : [];
  const fieldGoalVisible = Boolean(viewer && viewer.team === room.possessionTeam &&
    (room.fieldGoalDecisionPending || room.fieldGoalMode));
  const fieldGoalTiming = fieldGoalVisible
    ? getFieldGoalTiming(room, Number(room.fieldGoalDistance) ||
        Math.round(getDistanceToTargetYards(room.possessionTeam, room.lineOfScrimmage, room) + 17), room.possessionTeam)
    : null;

  return {
    code: room.code,
    players: getVisiblePlayers(room, canSeeRoute),
    playerCount: Object.keys(room.players).length,
    readyCount: Object.values(room.players).filter(p => p.ready).length,
    allPlayersReady: allPlayersReady(room),
    humanOffenseCount: getOffensivePlayers(room).length,

    gameMode: room.gameMode,
    careerMode: Boolean(room.careerMode),
    careerPlayerPosition: room.careerPlayerPosition || null,
    careerTeamName: room.careerTeamName || null,
    careerOpponentName: room.careerOpponentName || null,
    franchiseFullTeamMode: Boolean(room.franchiseFullTeamMode),
    franchiseGamePlan: room.franchiseGamePlan || {},
    franchiseDefensivePlan: room.franchiseDefensivePlan || {},
    franchiseCoverageScheme: room.aiFullTeamCoverageScheme || room.franchiseCoverageScheme || "man",
    franchiseCoverageLabel: FULL_TEAM_COVERAGE_LABELS[room.aiFullTeamCoverageScheme || room.franchiseCoverageScheme || "man"] || "MAN • MATCHUP COVERAGE",
    coinTossPending: Boolean(room.coinTossPending),
    halftimePending: Boolean(room.halftimePending),
    // Coverage play art is private to the franchise user and only appears while
    // their team is defending. The offense never receives defensive assignments.
    franchiseCoverageVisuals: room.franchiseFullTeamMode && viewer?.team === "A" && room.possessionTeam !== "A"
      ? getFranchiseCoverageVisuals(room)
      : [],
    franchiseRoutePackageIndex: room.franchiseFullTeamMode ? (Number(room.franchiseRoutePackageIndex) || 0) : 0,
    franchisePlayCall: room.franchiseFullTeamMode ? getCurrentFullTeamPlayCall(room).label : "PASS PLAY",
    franchiseCustomPlaybook: room.franchiseFullTeamMode && viewer?.team === "A"
      ? (room.franchiseCustomPlaybook || []).map(play => ({ id: play.id, name: play.name }))
      : [],
    franchiseSelectedCustomPlayId: room.franchiseFullTeamMode && viewer?.team === "A"
      ? room.franchiseSelectedCustomPlayId || ""
      : "",
    franchiseControlledPlayerId: viewer && room.franchiseFullTeamMode ? (room.franchiseControlledPlayerId || null) : null,
    franchiseControlOptions: controlOptions,
    crowd,
    hasStartedGame: room.hasStartedGame,
    introActive: Boolean(room.introActive),
    introCompleted: Boolean(room.introCompleted),

    chatMessages: room.chatMessages.slice(-40),

    aiReceiverAEnabled: room.aiReceiverAEnabled,
    aiCornerbackAEnabled: room.aiCornerbackAEnabled,
    aiReceiverBEnabled: room.aiReceiverBEnabled,
    aiCornerbackBEnabled: room.aiCornerbackBEnabled,

    playStarted: room.playStarted,
    playEnded: room.playEnded,
    currentPlayType: room.currentPlayType || null,
    currentPlayCall: room.currentPlayCall || null,
    countdownStarted: room.countdownStarted,
    interceptionReturn: Boolean(room.interceptionReturn),
    returningTeam: room.returningTeam || null,
    ballCarrier: room.ballCarrier || null,
    hasCaughtBall: Boolean(room.hasCaughtBall),

    down: room.down,
    yardsToGo: room.yardsToGo,
    lineOfScrimmage: room.lineOfScrimmage,
    midfieldReached: room.midfieldReached,
    driveOver: room.driveOver,

    teamAScore: room.teamAScore,
    teamBScore: room.teamBScore,
    possessionTeam: room.possessionTeam,
    offenseDirection: getDirection(room.possessionTeam, room),
    quarter: room.quarter,
    overtime: room.overtime,
    overtimeNumber: room.overtimeNumber,
    gameOver: room.gameOver,
    gameWinner: room.gameWinner,

    qbTimeLeft: room.qbTimeLeft,
    routePreview: canSeeRoute && !crowd?.disruption ? getRoutePreview(room) : [],

    fieldGoalDecisionPending: Boolean(viewer && viewer.team === room.possessionTeam && room.fieldGoalDecisionPending),
    fieldGoalMode: Boolean(viewer && viewer.team === room.possessionTeam && room.fieldGoalMode),
    fieldGoalDistance: room.fieldGoalDistance,
    canAttemptFieldGoal: Boolean(room.midfieldReached),
    fieldGoalIdealPower: fieldGoalTiming?.idealPower ?? null,
    fieldGoalTolerance: fieldGoalTiming?.tolerance ?? null,
    fieldGoalDecisionMade: room.fieldGoalDecisionMade
  };
}

function updateRoom(room) {
  // Franchise broadcasts its own side's route previews; standard rooms keep
  // route information scoped to the offense through the private update below.
  io.to(room.code).emit("roomUpdate", roomInfo(room));

  // Send route information only to the offense and All-Time QB.
  for (const player of Object.values(room.players)) {
    if (canPlayerSeeRoute(room, player) || (room.franchiseFullTeamMode && player.team === "A")) {
      io.to(player.id).emit(
        "roomUpdate",
        roomInfo(room, player)
      );
    }
  }
}

function broadcastPlayerMove(room, player) {
  io.to(room.code).emit("playerMoved", {
    id: player.id,
    x: player.x,
    y: player.y,
    routeName: room.franchiseMode && room.possessionTeam === "A" && player.team === "A" && player.aiType === "receiver"
      ? (player.route?.name || null)
      : undefined
  });
}

function broadcastResetPositions(room) {
  const visiblePlayers = [
    ...Object.values(room.players).filter(player => getEffectiveRole(room, player) !== "inactive"),
    ...getActiveAIPlayers(room)
  ];

  if (!hasHumanQB(room)) {
    visiblePlayers.push(room.autoQB);
  }

  for (const player of visiblePlayers) {
    broadcastPlayerMove(room, player);
  }

  io.to(room.code).emit("positionsReset", {
    positions: visiblePlayers.map(player => ({ id: player.id, x: player.x, y: player.y }))
  });
  updateRoom(room);
}

function chooseAIRoute(excludeName = null) {
  // Mix in short concepts regularly instead of filtering them out entirely.
  // Around 30% of route assignments are short routes; the rest are medium/deep.
  const shortRoutes = AI_ROUTES.filter(route => {
    const lastPoint = route.points[route.points.length - 1];
    return lastPoint && lastPoint[0] < 220;
  });
  const longerRoutes = AI_ROUTES.filter(route => {
    const lastPoint = route.points[route.points.length - 1];
    return lastPoint && lastPoint[0] >= 220;
  });

  const chooseFrom = routes => {
    const differentRoute = routes.filter(route => route.name !== excludeName);
    const choices = differentRoute.length ? differentRoute : routes;
    return choices[Math.floor(Math.random() * choices.length)];
  };

  if (shortRoutes.length && Math.random() < 0.30) {
    return chooseFrom(shortRoutes);
  }

  return chooseFrom(longerRoutes.length ? longerRoutes : AI_ROUTES);
}

function setAIRoute(receiver, route) {
  if (!receiver || !route) return;

  receiver.route = route;
  receiver.routeStep = 0;
  receiver.routeStartX = receiver.x;
  receiver.routeStartY = receiver.y;
  receiver.routeFinished = false;
  receiver.routePauseUntil = 0;
  receiver.aiProtectionRole = null;
  receiver.vx = 0;
  receiver.vy = 0;
}

const FULL_TEAM_ROUTE_PACKAGES = [
  { id: "balanced", wr: ["SLANT", "QUICK OUT", "DEEP GO"], te: "SHORT COMEBACK", teRelease: true },
  { id: "quick", wr: ["SHORT COMEBACK", "CROSSING ROUTE", "SLANT"], te: "QUICK OUT", teRelease: false },
  { id: "vertical", wr: ["DEEP GO", "POST", "CORNER"], te: "DEEP SLANT", teRelease: true },
  { id: "crossing", wr: ["CROSSING ROUTE", "CROSSING ROUTE", "SHORT COMEBACK"], te: "POST", teRelease: false },
  { id: "flood", wr: ["CORNER", "DEEP SLANT", "DEEP GO"], te: "QUICK OUT", teRelease: true }
];

function chooseFullTeamPackageRoute(receiver, routeName) {
  const matches = AI_ROUTES.filter(route => String(route.name || "").toUpperCase() === String(routeName || "").toUpperCase());
  if (!matches.length) return chooseAIRoute();
  if (matches.length === 1) return matches[0];
  const wantedSign = Number(receiver?.y) < 250 ? 1 : -1;
  return matches.find(route => {
    const last = route.points?.[route.points.length - 1];
    return last && Math.sign(Number(last[1]) || 0) === wantedSign;
  }) || matches[0];
}

function makeFranchiseCustomRoute(receiver, slot, normalizedPoints, playName) {
  const designerStarts = {
    WR1: { x: 155, y: 370 },
    WR2: { x: 745, y: 370 },
    TE: { x: 610, y: 370 },
    RB: { x: 450, y: 445 }
  };
  const start = designerStarts[slot];
  if (!start || !Array.isArray(normalizedPoints) || normalizedPoints.length < 2) return null;
  // The designer places WR1 on the left and WR2 on the right. The live
  // field uses the same orientation: left maps to the upper sideline and
  // right maps to the lower sideline, so route direction keeps its sign.
  const lateralOrientation = 1;
  const origin = normalizedPoints[0];
  const points = normalizedPoints.slice(1).map(point => {
    const canvasX = Number(point.x) * 900;
    const canvasY = Number(point.y) * 500;
    const forward = Math.max(-55, Math.min(700, (Number(origin.y) * 500 - canvasY) * 1.7));
    const lateral = Math.max(-210, Math.min(210, (canvasX - Number(origin.x) * 900) * 0.46 * lateralOrientation));
    return [Math.round(forward), Math.round(lateral)];
  }).filter(point => Math.abs(point[0]) + Math.abs(point[1]) >= 8);
  if (!points.length) return null;
  return {
    name: `CUSTOM • ${String(playName || "PLAY").slice(0, 24)}`,
    points,
    custom: true
  };
}

function clearAIRoute(receiver, blockRole = "pass-protect") {
  if (!receiver) return;
  receiver.route = null;
  receiver.routeStep = 0;
  receiver.routeStartX = receiver.x;
  receiver.routeStartY = receiver.y;
  receiver.routeFinished = true;
  receiver.routePauseUntil = 0;
  receiver.aiProtectionRole = blockRole;
  receiver.vx = 0;
  receiver.vy = 0;
}

function assignNextAIRoute(room) {
  const receivers = getAIReceivers(room);
  if (!receivers.length) return;

  if (room.franchiseFullTeamMode) {
    const playCall = getCurrentFullTeamPlayCall(room);
    if (playCall.customPlay?.drawnRoutes) {
      const drawnRoutes = playCall.customPlay.drawnRoutes;
      for (const receiver of receivers) {
        const slot = receiver.position === "WR"
          ? `WR${Math.max(1, Number(receiver.aiSlot) || 1)}`
          : receiver.position === "TE" ? "TE"
          : receiver.position === "RB" ? "RB" : "";
        const route = slot ? makeFranchiseCustomRoute(
          receiver, slot, drawnRoutes[slot], playCall.customPlay.name
        ) : null;
        if (route) {
          setAIRoute(receiver, route);
        } else if (receiver.position === "WR") {
          // If the designer left a WR without a drawn path, keep the formation
          // functional with a simple slant instead of parking the receiver.
          setAIRoute(receiver, chooseFullTeamPackageRoute(receiver, "SLANT"));
        } else {
          clearAIRoute(receiver, receiver.position === "RB" ? "pass-protect" : "edge-block");
        }
      }
      room.pendingAIRoutes = {};
      room.pendingAIRoute = null;
      return;
    }
    if (playCall.id !== "pass") {
      for (const receiver of receivers) {
        clearAIRoute(receiver, receiver.position === "RB" ? "run-carrier" : "run-block");
      }
      room.pendingAIRoutes = {};
      room.pendingAIRoute = null;
      return;
    }
    const packageIndex = Math.max(0, Math.min(FULL_TEAM_ROUTE_PACKAGES.length - 1,
      Number.isFinite(Number(playCall.routePackageIndex))
        ? Number(playCall.routePackageIndex)
        : Math.floor(Number(room.franchiseRoutePackageIndex) || 0)));
    room.franchiseRoutePackageIndex = packageIndex;
    const routePackage = FULL_TEAM_ROUTE_PACKAGES[packageIndex];
    for (const receiver of receivers) {
      if (receiver.position === "RB") {
        // The back stays in protection. He is a check-down only after the
        // quarterback actually targets him, never a default route runner.
        clearAIRoute(receiver, "pass-protect");
        continue;
      }
      if (receiver.position === "TE") {
        // Some route packages release the tight end; others keep him attached
        // to the edge of the offensive line as an extra blocker.
        if (!routePackage.teRelease) {
          clearAIRoute(receiver, "edge-block");
          continue;
        }
        setAIRoute(receiver, chooseFullTeamPackageRoute(receiver, routePackage.te));
        continue;
      }
      const slotIndex = Math.max(0, Number(receiver.aiSlot || 1) - 1);
      const selectedRoute = routePackage.wr[slotIndex] || routePackage.wr[0];
      setAIRoute(receiver, chooseFullTeamPackageRoute(receiver, selectedRoute));
    }
    room.pendingAIRoutes = {};
    room.pendingAIRoute = null;
    return;
  }

  const pendingRoutes = room.pendingAIRoutes && typeof room.pendingAIRoutes === "object"
    ? room.pendingAIRoutes
    : {};

  receivers.forEach((receiver, index) => {
    const slot = Number(receiver.aiSlot || index + 1);
    const savedAudible = pendingRoutes[slot] || (slot === 1 ? room.pendingAIRoute : null);
    const route = savedAudible || chooseAdaptiveAIRoute(room, receiver);
    setAIRoute(receiver, route);
  });

  room.pendingAIRoutes = {};
  room.pendingAIRoute = null;
}

function resetPositions(room) {
  syncRoles(room);
  if (room.franchiseFullTeamMode) assignFullTeamCoverage(room);
  const direction = getDirection(room.possessionTeam, room);

  if (room.franchiseFullTeamMode) {
    const offenseTeam = room.possessionTeam;
    const defenseTeam = otherTeam(offenseTeam);
    const fullTeamQbOffset = 86;
    const qbX = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, room.lineOfScrimmage - direction * fullTeamQbOffset));
    const setPlayer = (player, x, y) => {
      if (!player) return;
      player.x = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, x));
      player.y = Math.max(18, Math.min(482, y));
      player.vx = 0;
      player.vy = 0;
      player.lastMoveAt = Date.now();
      player.calling = false;
      player.lastCall = 0;
      player.routeStep = 0;
      player.routeStartX = player.x;
      player.routeStartY = player.y;
      player.routeFinished = !player.route;
    };

    setPlayer(room.autoQB, qbX, 250);
    for (const player of Object.values(room.aiPlayers || {})) {
      if (["receiver", "runningBack", "tightEnd", "offensiveLine"].includes(player.aiType) && player.team === offenseTeam) {
        if (player.position === "RB") {
          // The back is set behind the quarterback, not between the QB and LOS.
          setPlayer(player, qbX - direction * 42, 250);
        } else if (player.position === "WR") {
          const y = player.aiSlot === 1 ? 68 : 432;
          setPlayer(player, room.lineOfScrimmage - direction * 46, y);
        } else if (player.position === "TE") {
          // Attached to the end of the two-man offensive line.
          setPlayer(player, room.lineOfScrimmage - direction * 9, 352);
        } else if (player.aiType === "offensiveLine") {
          const y = player.aiSlot === 1 ? 210 : 290;
          setPlayer(player, room.lineOfScrimmage - direction * 15, y);
        }
      } else if (["cornerback", "safety", "linebacker", "defensiveLine"].includes(player.aiType) && player.team === defenseTeam) {
        let depth = 42;
        let lane = 250;
        const front = room.aiFullTeamDefensivePlan?.front || "base";
        if (player.aiType === "defensiveLine") {
          depth = front === "wide" ? 40 : front === "tight" || front === "goal-line" ? 20 : 30;
          lane = player.aiSlot === 1
            ? (front === "wide" ? 175 : front === "tight" ? 225 : 210)
            : (front === "wide" ? 325 : front === "tight" ? 275 : 290);
        } else if (player.aiType === "linebacker") {
          depth = front === "wide" ? 78 : front === "goal-line" ? 42 : front === "tight" ? 54 : 64;
          lane = player.aiSlot === 1 ? (front === "wide" ? 120 : 145) : (front === "wide" ? 380 : 355);
        } else if (player.aiType === "cornerback") {
          depth = front === "goal-line" ? 30 : 50;
          lane = player.aiSlot === 1 ? 68 : 432;
        } else if (player.aiType === "safety") {
          depth = front === "goal-line" ? 82 : 136;
          lane = 250;
        }
        setPlayer(player, room.lineOfScrimmage + direction * depth, lane);
      }
    }
  } else {
    const receivers = getReceivers(room);
    const defenders = getDefenders(room);
    const allPlayers = [...Object.values(room.players), ...Object.values(room.aiPlayers)];
    for (const player of allPlayers) {
      const role = getEffectiveRole(room, player);
      if (role === "qb") {
        player.x = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, room.lineOfScrimmage - direction * QB_OFFSET));
        player.y = 250;
      } else if (role === "wr") {
        const index = receivers.findIndex(p => p.id === player.id);
        player.x = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, room.lineOfScrimmage - direction * 35));
        player.y = index >= 0 ? [155, 345, 250][index] ?? 250 : 250;
      } else {
        const index = defenders.findIndex(p => p.id === player.id);
        player.x = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, room.lineOfScrimmage + direction * 40));
        player.y = index >= 0 ? [155, 345][index % 2] : 250;
      }
      player.vx = 0;
      player.vy = 0;
      player.lastMoveAt = Date.now();
      player.calling = false;
      player.lastCall = 0;
    }
    room.autoQB.x = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, room.lineOfScrimmage - direction * QB_OFFSET));
    room.autoQB.y = 250;
  }

  room.ballPosition = null;
  room.ballInFlight = false;
  room.aiOLAssignments = Object.create(null);
  room.aiOLBlockEngagements = Object.create(null);
  room.aiFullTeamCoverageAssignments = Object.create(null);
  room.ballCarrier = null;
  room.hasCaughtBall = false;
  room.ballCarrierType = null;
  room.fullTeamRunTargetY = 250;
  room.passTarget = null;
  room.interceptionSpot = null;
  room.qbTimeLeft = QB_CLOCK_SECONDS;
  if (room.franchiseFullTeamMode) assignFullTeamMatchups(room);
  io.to(room.code).emit("clearBall");
  broadcastResetPositions(room);
}

function getFieldGoalTiming(room, distanceYards, team = room.possessionTeam) {
  const kickerRatings = createGeneratedPositionRatings(team || "A", "K", 1);
  const kickAccuracy = Number(kickerRatings.kickAccuracy) || 80;
  const kickPower = Number(kickerRatings.kickPower) || 80;
  const idealPower = clampGameplay(distanceYards / (65 + (kickPower - 80) * 0.28), 0.25, 0.96);
  const tolerance = clampGameplay(0.075 - distanceYards * 0.00055 + (kickAccuracy - 80) * 0.0007, 0.025, 0.09);
  return { idealPower, tolerance, kickAccuracy, kickPower };
}

function completeFieldGoalAttempt(room, made, distanceYards, kickerName, kickerId = null) {
  room.fieldGoalDecisionPending = false;
  room.fieldGoalMode = false;
  room.playStarted = false;
  room.playEnded = true;
  room.driveOver = true;
  const safeName = kickerName || "AI Kicker";
  recordGameHighlight(room, {
    type: made ? "fieldGoalMade" : "fieldGoalMissed",
    team: room.possessionTeam,
    playerName: safeName,
    playerId: kickerId,
    detail: made
      ? `${safeName} made a ${Math.round(distanceYards)}-yard field goal for Team ${room.possessionTeam}.`
      : `${safeName}'s ${Math.round(distanceYards)}-yard field goal attempt was no good.`,
    priority: made ? 55 : 22
  });
  io.to(room.code).emit("playEnded", {
    reason: made ? "fieldGoalMade" : "fieldGoalMissed",
    playHighlights: [room.gameHighlights[room.gameHighlights.length - 1]].filter(Boolean)
  });
  if (made) {
    if (room.possessionTeam === "A") room.teamAScore += 3;
    else room.teamBScore += 3;
  }
  io.to(room.code).emit("fieldGoalResult", {
    made: Boolean(made),
    points: made ? 3 : 0,
    distance: Math.round(distanceYards)
  });
  updateRoom(room);
  beginNextPossession(room, room.lineOfScrimmage);
}

function resolveAIFourthDownDecision(room) {
  if (!room || room.aiFourthDownDecisionPending || room.fieldGoalDecisionMade) return;
  room.aiFourthDownDecisionPending = true;
  room.countdownStarted = false;
  room.playStarted = false;
  room.fieldGoalDecisionPending = false;
  room.fieldGoalDecisionMade = true;
  const team = room.possessionTeam;
  const distance = Math.round(getDistanceToTargetYards(team, room.lineOfScrimmage, room) + 17);
  const kicker = getFieldGoalTiming(room, distance, team);
  const ownScore = team === "A" ? room.teamAScore : room.teamBScore;
  const otherScore = team === "A" ? room.teamBScore : room.teamAScore;
  const trailing = ownScore < otherScore;
  const closeLate = room.quarter >= 4 && Math.abs(ownScore - otherScore) <= 10;
  const practicalRange = 43 + (kicker.kickPower - 80) * 0.42;
  const shortYardage = Number(room.yardsToGo) <= 2;
  const canKick = Boolean(room.midfieldReached);
  const shouldKick = canKick && (distance <= 39 || (distance <= practicalRange && (trailing || closeLate || Math.abs(ownScore - otherScore) <= 3)));
  const shouldPunt = !shouldKick && !shortYardage && !trailing && (distance > 43 || !room.midfieldReached);

  room.aiFourthDownTimer = setTimeout(() => {
    room.aiFourthDownTimer = null;
    if (room.gameOver || room.possessionTeam !== team) {
      room.aiFourthDownDecisionPending = false;
      return;
    }
    if (!shouldKick || (shortYardage && distance > 36 && !trailing && !closeLate)) {
      if (shouldPunt) {
        room.aiFourthDownDecisionPending = false;
        executeGridironPunt(room, team, null);
      } else {
        room.aiFourthDownDecisionPending = false;
        io.to(room.code).emit("fieldGoalDecisionClosed");
        updateRoom(room);
      }
      return;
    }

    const kickerName = `${team === "A" ? "Home" : "Away"} Kicker`;
    io.to(room.code).emit("aiFieldGoalAnnouncement", {
      team,
      distance,
      kickerName,
      message: `TEAM ${team} IS ATTEMPTING A ${distance}-YARD FIELD GOAL`,
      announcementDuration: 3000
    });
    updateRoom(room);

    // Give the broadcast announcement time to register before the result.
    room.aiFourthDownTimer = setTimeout(() => {
      room.aiFourthDownTimer = null;
      room.aiFourthDownDecisionPending = false;
      if (room.gameOver || room.possessionTeam !== team) return;
      const distancePenalty = Math.max(0, distance - 30) * 0.014;
      const makeChance = clampGameplay(0.965 - distancePenalty + (kicker.kickAccuracy - 80) * 0.0035, 0.16, 0.97);
      completeFieldGoalAttempt(room, Math.random() < makeChance, distance, kickerName, null);
    }, 1900);
  }, 520);
  updateRoom(room);
}

function executeGridironPunt(room, kickingTeam, socketId = null) {
  if (!room || room.gameOver || room.possessionTeam !== kickingTeam || room.down !== 4) return false;
  clearQBTimer(room);
  room.fieldGoalDecisionPending = false;
  room.fieldGoalDecisionMade = false;
  room.fieldGoalMode = false;
  room.aiFourthDownDecisionPending = false;
  const distance = Math.round(36 + Math.random() * 13);
  const direction = getDirection(kickingTeam, room);
  const receivingTeam = otherTeam(kickingTeam);
  const rawLandingSpot = room.lineOfScrimmage + direction * distance * PIXELS_PER_YARD;
  const crossedGoal = direction === 1 ? rawLandingSpot >= FIELD_END : rawLandingSpot <= FIELD_START;
  const landingSpot = crossedGoal
    ? getOwnTen(receivingTeam, room)
    : Math.max(FIELD_START, Math.min(FIELD_END, rawLandingSpot));
  io.to(room.code).emit("puntResult", {
    kickingTeam,
    receivingTeam,
    distance,
    touchback: crossedGoal,
    landingSpot,
    message: crossedGoal
      ? `PUNT THROUGH THE END ZONE — ${receivingTeam} STARTS AT ITS OWN 10.`
      : `PUNT OF ${distance} YARDS — ${receivingTeam} TAKES OVER. NO RETURN.`
  });
  beginNextPossession(room, landingSpot, {
    completedPossessionTeam: kickingTeam,
    nextPossessionTeam: receivingTeam
  });
  if (socketId) {
    const player = room.players?.[socketId];
    if (player) io.to(socketId).emit("fieldGoalDecisionClosed");
  }
  return true;
}

function isFieldGoalDecisionEligible(room) {
  return !isClassic(room) && room.down === 4 && !room.gameOver;
}

function offerFieldGoalDecision(room) {
  if (
    room.fieldGoalDecisionPending ||
    room.fieldGoalMode ||
    room.fieldGoalDecisionMade
  ) return;

  const offensePlayers = Object.values(room.players || {}).filter(player => player.team === room.possessionTeam);
  const aiControlledOffense = room.franchiseMode
    ? room.possessionTeam !== "A"
    : offensePlayers.length === 0;
  if (aiControlledOffense) {
    resolveAIFourthDownDecision(room);
    return;
  }

  room.fieldGoalDecisionPending = true;
  room.fieldGoalDistance = Math.round(
    getDistanceToTargetYards(room.possessionTeam, room.lineOfScrimmage, room) + 17
  );
  room.countdownStarted = false;
  room.playStarted = false;
  const timing = getFieldGoalTiming(room, room.fieldGoalDistance, room.possessionTeam);
  const payload = {
    possessionTeam: room.possessionTeam,
    distance: room.fieldGoalDistance,
    lineOfScrimmage: room.lineOfScrimmage,
    offenseDirection: getDirection(room.possessionTeam, room),
    idealPower: timing.idealPower,
    tolerance: timing.tolerance,
    canAttemptFieldGoal: Boolean(room.midfieldReached)
  };
  for (const player of offensePlayers) io.to(player.id).emit("fieldGoalDecision", payload);
  updateRoom(room);
}

function clearQBTimer(room) {
  clearInterval(room.qbTimer);
  room.qbTimer = null;
}

function startQBTimer(room) {
  clearQBTimer(room);

  room.qbTimeLeft = QB_CLOCK_SECONDS;
  io.to(room.code).emit("qbClock", room.qbTimeLeft);

  room.qbTimer = setInterval(() => {
    if (!room.playStarted || room.playEnded) {
      clearQBTimer(room);
      return;
    }

    room.qbTimeLeft--;
    io.to(room.code).emit("qbClock", room.qbTimeLeft);

    if (room.qbTimeLeft <= 0) {
      clearQBTimer(room);
      endPlay(room, "sack");
    }
  }, 1000);
}

function getFullTeamCoverageReceivers(room) {
  const skillTypes = new Set(["receiver", "runningBack", "tightEnd"]);
  return Object.values(room.aiPlayers || {})
    .filter(player => skillTypes.has(player.aiType) && player.team === room.possessionTeam)
    .sort((a, b) => (a.joinOrder || a.aiSlot || 1) - (b.joinOrder || b.aiSlot || 1));
}

const FULL_TEAM_PLAY_CALLS = [
  { id: "pass", label: "PASS • BALANCED", routePackageIndex: 0 },
  { id: "pass", label: "PASS • QUICK", routePackageIndex: 1 },
  { id: "pass", label: "PASS • VERTICAL", routePackageIndex: 2 },
  { id: "pass", label: "PASS • CROSSING", routePackageIndex: 3 },
  { id: "pass", label: "PASS • FLOOD", routePackageIndex: 4 },
  { id: "inside-run", label: "INSIDE RUN" },
  { id: "outside-run", label: "OUTSIDE RUN" },
  { id: "qb-option", label: "QB OPTION" }
];

function chooseAIFullTeamPlayCall(room) {
  const down = Math.max(1, Math.min(4, Math.floor(Number(room?.down) || 1)));
  const yards = Math.max(1, Number(room?.yardsToGo) || 10);
  const scoreFor = room?.possessionTeam === "A" ? Number(room.teamAScore) || 0 : Number(room.teamBScore) || 0;
  const scoreAgainst = room?.possessionTeam === "A" ? Number(room.teamBScore) || 0 : Number(room.teamAScore) || 0;
  const lateAndTrailing = Number(room?.quarter) >= 4 && scoreFor < scoreAgainst;
  const lateAndLeading = Number(room?.quarter) >= 4 && scoreFor > scoreAgainst;

  // Situational play selection: runs are a change-up, not the default.
  // The AI will not call a designed run on 3rd-and-6+ or 3rd-and-10,
  // and it prefers a pass when it needs a meaningful chunk of yardage.
  let runChance = 0;
  if (down === 1) {
    runChance = yards <= 2 ? 0.28 : 0.22;
  } else if (down === 2) {
    runChance = yards <= 2 ? 0.30 : yards <= 4 ? 0.23 : yards <= 6 ? 0.10 : yards <= 9 ? 0.02 : 0;
  } else if (down === 3) {
    runChance = yards <= 1 ? 0.17 : yards <= 3 ? 0.10 : yards <= 5 ? 0.02 : 0;
  } else if (down === 4) {
    runChance = yards <= 1 ? 0.06 : 0;
  }

  // A trailing team in the fourth quarter needs possessions and clock stops.
  if (lateAndTrailing && yards > 2) runChance = 0;
  // A leading team can lean slightly more on the run, but never on 3rd-and-long.
  if (lateAndLeading && down <= 2 && yards <= 8) runChance = Math.min(0.34, runChance + 0.06);

  // RB vision and the offensive line's run-blocking ratings influence whether
  // the AI trusts its ground game, without overriding down-and-distance logic.
  const backs = Object.values(room?.aiPlayers || {}).filter(player => player.team === room?.possessionTeam && player.position === "RB");
  const blockers = Object.values(room?.aiPlayers || {}).filter(player => player.team === room?.possessionTeam && player.aiType === "offensiveLine");
  const rbVision = backs.length ? getPlayerRating(room, backs[0], "vision", 78) : 78;
  const avgRunBlock = blockers.length
    ? blockers.reduce((sum, player) => sum + getPlayerRating(room, player, "blocking", 78), 0) / blockers.length
    : 78;
  const runQuality = ((rbVision - 78) * 0.0010) + ((avgRunBlock - 78) * 0.00065);
  runChance = clampGameplay(runChance + runQuality, 0, 0.38);

  // These are hard pass situations. Attribute bonuses must never make the
  // AI call a designed run on 3rd-and-6+, 2nd-and-10+, or 4th-and-2+.
  if ((down === 3 && yards >= 6) || (down === 2 && yards >= 10) || (down === 4 && yards > 1)) {
    runChance = 0;
  }
  if (lateAndTrailing && down >= 2 && yards > 2) runChance = 0;

  if (Math.random() < runChance) {
    const runRoll = Math.random();
    if (runRoll < 0.08 && down <= 2 && yards <= 2) {
      return { id: "qb-option", label: "QB OPTION" };
    }
    return runRoll < 0.78
      ? { id: "inside-run", label: "INSIDE RUN" }
      : { id: "outside-run", label: "OUTSIDE RUN" };
  }

  let routePackageIndex;
  if (down === 3 && yards >= 8) {
    routePackageIndex = Math.random() < 0.56 ? 2 : 4; // vertical / flood on long yardage
  } else if (down === 3 && yards <= 3) {
    routePackageIndex = Math.random() < 0.66 ? 1 : 0; // quick answers on short yardage
  } else if (down === 2 && yards >= 9) {
    routePackageIndex = Math.random() < 0.58 ? 2 : 3;
  } else {
    const roll = Math.random();
    routePackageIndex = roll < 0.38 ? 0 : roll < 0.66 ? 1 : roll < 0.84 ? 3 : 4;
  }
  if (lateAndTrailing && down >= 2) routePackageIndex = Math.random() < 0.62 ? 2 : 4;
  const passCall = FULL_TEAM_PLAY_CALLS[Math.max(0, Math.min(4, routePackageIndex))];
  return { ...passCall };
}

function getCurrentFullTeamPlayCall(room) {
  if (!room?.franchiseFullTeamMode) return FULL_TEAM_PLAY_CALLS[0];
  if (room.possessionTeam !== "A" && room.aiFullTeamPlayCall) return room.aiFullTeamPlayCall;
  const selectedCustom = (room.franchiseCustomPlaybook || []).find(play => play.id === room.franchiseSelectedCustomPlayId);
  if (selectedCustom) {
    return { id: "pass", label: `CUSTOM • ${selectedCustom.name}`, customPlay: selectedCustom };
  }
  const index = ((Math.floor(Number(room.franchisePlayCallIndex) || 0) % FULL_TEAM_PLAY_CALLS.length) + FULL_TEAM_PLAY_CALLS.length) % FULL_TEAM_PLAY_CALLS.length;
  return FULL_TEAM_PLAY_CALLS[index];
}

function advanceFranchisePlayCall(room) {
  const customPlays = Array.isArray(room.franchiseCustomPlaybook) ? room.franchiseCustomPlaybook : [];
  const selectedIndex = customPlays.findIndex(play => play.id === room.franchiseSelectedCustomPlayId);
  const currentIndex = selectedIndex >= 0
    ? FULL_TEAM_PLAY_CALLS.length + selectedIndex
    : ((Math.floor(Number(room.franchisePlayCallIndex) || 0) % FULL_TEAM_PLAY_CALLS.length) + FULL_TEAM_PLAY_CALLS.length) % FULL_TEAM_PLAY_CALLS.length;
  const nextIndex = (currentIndex + 1) % (FULL_TEAM_PLAY_CALLS.length + customPlays.length);
  if (nextIndex < FULL_TEAM_PLAY_CALLS.length) {
    room.franchisePlayCallIndex = nextIndex;
    room.franchiseSelectedCustomPlayId = null;
  } else {
    room.franchiseSelectedCustomPlayId = customPlays[nextIndex - FULL_TEAM_PLAY_CALLS.length]?.id || null;
  }
  room.currentPlayCall = getCurrentFullTeamPlayCall(room).label;
  assignNextAIRoute(room);
}

function sanitizeFranchiseDefensiveMatchups(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const cb1 = source.cb1 === "wr2" ? "wr2" : "wr1";
  let cb2 = source.cb2 === "wr1" ? "wr1" : "wr2";
  if (cb1 === cb2) cb2 = cb1 === "wr1" ? "wr2" : "wr1";
  return { cb1, cb2 };
}
function sanitizeFranchiseDefensivePlan(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const allowed = {
    front: new Set(["base", "wide", "tight", "goal-line"]),
    coverage: new Set(["man", "cover2", "cover3", "cover4"]),
    pressure: new Set(["balanced", "lb-blitz", "safety-blitz"]),
    safetyHelp: new Set(["none", "wr1", "wr2", "te"])
  };
  const pick = (key, fallback) => allowed[key].has(String(source[key] || "")) ? String(source[key]) : fallback;
  return {
    front: pick("front", "base"),
    coverage: pick("coverage", "man"),
    pressure: pick("pressure", "balanced"),
    safetyHelp: pick("safetyHelp", "none")
  };
}

const FULL_TEAM_COVERAGE_LABELS = {
  man: "MAN • MATCHUP COVERAGE",
  cover2: "COVER 2 • TWO-LEVEL SHELL",
  cover3: "COVER 3 • THREE-DEEP SHELL",
  cover4: "COVER 4 • DEEP QUARTERS"
};

function normalizeFullTeamCoverageScheme(value = "man") {
  return ["man", "cover2", "cover3", "cover4"].includes(String(value)) ? String(value) : "man";
}

function assignFullTeamCoverage(room) {
  if (!room?.franchiseFullTeamMode) return;
  const defenseTeam = otherTeam(room.possessionTeam);
  const userPlan = sanitizeFranchiseDefensivePlan(room.franchiseDefensivePlan || {});
  let plan = defenseTeam === "A"
    ? { ...userPlan }
    : sanitizeFranchiseDefensivePlan({ front: "base", coverage: "man", pressure: "balanced", safetyHelp: "none" });

  // When the CPU is defending Team A, it studies repeated targets and routes
  // and makes measured adjustments. It never overwrites the user's saved plan.
  if (defenseTeam === "B" && room.possessionTeam === "A") {
    const adaptive = ensureAdaptiveAIState(room);
    const userReceivers = getFullTeamCoverageReceivers(room)
      .filter(player => player.position === "WR")
      .sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
    const recentTargets = adaptive.recentTargets.slice(-8).map(item => item.receiverId);
    const countFor = player => player ? recentTargets.filter(id => id === player.id).length : 0;
    if (countFor(userReceivers[0]) >= 3) plan.safetyHelp = "wr1";
    else if (countFor(userReceivers[1]) >= 3) plan.safetyHelp = "wr2";

    const profile = room.franchiseAdaptiveProfile || {};
    // Carry the user's established Franchise tendencies into the next matchup.
    // A run-leaning coach sees a tighter front; a deep-pass tendency draws a
    // wider front and more deep coverage before the first snap.
    if (profile.offenseTendency === "run" && Number(profile.offenseRate) >= 0.34) plan.front = "tight";
    else if (["deep", "playaction"].includes(profile.offenseTendency) && Number(profile.offenseRate) >= 0.34) plan.front = "wide";
    if (profile.routeTendency && Number(profile.routeRate) >= 0.34) {
      const profileRoute = String(profile.routeTendency).toUpperCase();
      if (/DEEP|GO|POST|CORNER|VERTICAL/.test(profileRoute)) plan.coverage = "cover4";
      else if (/SLANT|DRAG|QUICK|CURL|OUT/.test(profileRoute)) plan.coverage = "cover2";
    }
    const recentRoutes = adaptive.recentRoutes.slice(-8).map(item => String(item.route || "").toUpperCase());
    const deepRoutes = recentRoutes.filter(route => /DEEP|GO|POST|CORNER/.test(route)).length;
    if (deepRoutes >= 4) plan.coverage = "cover4";
    else if (recentRoutes.length >= 5 && deepRoutes <= 1) plan.coverage = "cover2";
  }

  const scheme = normalizeFullTeamCoverageScheme(plan.coverage);
  room.aiFullTeamDefensivePlan = { ...plan, coverage: scheme };
  room.aiFullTeamCoverageScheme = scheme;
  // This is the active shell used by the HUD. Keep the user's plan separate
  // so a CPU defensive call cannot leak into the user's next defensive series.
  room.franchiseCoverageScheme = scheme;
  if (defenseTeam === "A") room.franchiseDefensivePlan = { ...userPlan, coverage: scheme };

  const defense = getAIDefenders(room, defenseTeam);
  const corners = defense.filter(player => player.aiType === "cornerback").sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
  const safeties = defense.filter(player => player.aiType === "safety").sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
  const linebackers = defense.filter(player => player.aiType === "linebacker").sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
  const receivers = getFullTeamCoverageReceivers(room);
  const wideouts = receivers.filter(player => player.position === "WR").sort((a, b) => (a.aiSlot || 1) - (b.aiSlot || 1));
  const rb = receivers.find(player => player.position === "RB") || null;
  const te = receivers.find(player => player.position === "TE") || null;
  const wr1 = wideouts[0] || null;
  const wr2 = wideouts[1] || null;
  const assignments = Object.create(null);
  const man = (defender, receiver, matchupRole = null) => {
    if (defender && receiver) assignments[defender.id] = { type: "man", targetId: receiver.id, ...(matchupRole ? { matchupRole } : {}) };
  };
  const zone = (defender, depth, lane, widthX = 150, widthY = 82, zoneName = "", primaryReceiver = null) => {
    if (defender) assignments[defender.id] = {
      type: "zone", depth, lane, widthX, widthY, zoneName,
      // A zone defender owns one primary route threat for the entire play.
      // This stops overlapping zones from repeatedly choosing the same
      // nearest receiver and abandoning another receiver mid-route.
      targetId: primaryReceiver?.id || null
    };
  };
  let plannedLinebackerBlitz = null;
  const chosen = defenseTeam === "A"
    ? sanitizeFranchiseDefensiveMatchups(room.franchiseDefensiveMatchups)
    : { cb1: "wr1", cb2: "wr2" };
  const targetFor = key => chosen[key] === "wr2" ? (wr2 || wr1) : (wr1 || wr2);
  const cbTargets = [targetFor("cb1"), targetFor("cb2")];

  if (scheme === "man") {
    man(corners[0], cbTargets[0]);
    man(corners[1], cbTargets[1]);

    // Keep the two underneath matchups unique: one linebacker owns the RB,
    // and the other owns the TE. Do not let the safety and both LBs all
    // independently select the same target as routes develop.
    const rbLinebacker = linebackers.slice().sort((a, b) => {
      const fit = player => getPlayerRating(room, player, "coverage", 80) * 0.42 +
        getPlayerRating(room, player, "reaction", 80) * 0.24 +
        getPlayerRating(room, player, "strength", 80) * 0.18 +
        getPlayerRating(room, player, "awareness", 80) * 0.16;
      return fit(b) - fit(a);
    })[0] || null;
    const teLinebacker = linebackers.find(player => player.id !== rbLinebacker?.id) || null;
    man(rbLinebacker, rb, "runningBack");

    if (plan.pressure === "lb-blitz" && teLinebacker) {
      plannedLinebackerBlitz = teLinebacker;
      // When the second LB blitzes, the safety takes the TE rather than
      // leaving him completely uncovered.
      man(safeties[0], te, "tightEnd");
    } else {
      man(teLinebacker || safeties[0], te, "tightEnd");
    }

    for (const defender of [...linebackers, ...safeties]) {
      if (defender && !assignments[defender.id]) assignments[defender.id] = { type: "spy", targetId: null };
    }
  } else {
    // GRIDIRON's 7-on-7 shells keep distinct outside and underneath
    // responsibilities. Each defender receives a snap-time primary target;
    // the safety protects the deep middle instead of chasing whichever route
    // happens to be nearest on a particular update.
    const deepDepth = scheme === "cover2" ? 105 : scheme === "cover3" ? 155 : 178;
    zone(corners[0], deepDepth, 145, 170, 92, "outside-left", cbTargets[0]);
    zone(corners[1], deepDepth, 355, 170, 92, "outside-right", cbTargets[1]);
    zone(safeties[0], scheme === "cover2" ? 175 : 195, 250, 190, 115, "deep-middle");

    const leftLinebacker = linebackers[0] || null;
    const rightLinebacker = linebackers[1] || null;
    const underneathTargets = [rb, te].filter(Boolean);
    const chooseUnderneathTarget = lane => {
      if (!underneathTargets.length) return null;
      let bestIndex = 0;
      let bestGap = Infinity;
      underneathTargets.forEach((receiver, index) => {
        const gap = Math.abs(Number(receiver.y || 250) - lane);
        if (gap < bestGap) { bestGap = gap; bestIndex = index; }
      });
      return underneathTargets.splice(bestIndex, 1)[0] || null;
    };
    const leftUnderneathTarget = chooseUnderneathTarget(185);
    const rightUnderneathTarget = chooseUnderneathTarget(315);
    zone(leftLinebacker, 55, 185, 155, 76, "underneath-left", leftUnderneathTarget);
    zone(rightLinebacker, 55, 315, 155, 76, "underneath-right", rightUnderneathTarget);

    if (plan.pressure === "lb-blitz") {
      plannedLinebackerBlitz = rightLinebacker || leftLinebacker;
    }
  }

  if (plan.pressure === "lb-blitz" && plannedLinebackerBlitz) {
    // Preserve the underneath receiver the blitzing linebacker was assigned
    // to. In zone shells, the safety replaces that vacated matchup so a blitz
    // does not accidentally leave the RB or TE completely uncovered.
    const vacatedTargetId = assignments[plannedLinebackerBlitz.id]?.targetId || null;
    assignments[plannedLinebackerBlitz.id] = { type: "blitz", targetId: null };
    if (scheme !== "man" && safeties[0] && vacatedTargetId) {
      const vacatedReceiver = receivers.find(player => player.id === vacatedTargetId) || null;
      if (vacatedReceiver) man(safeties[0], vacatedReceiver, "blitzReplacement");
    }
  } else if (plan.pressure === "safety-blitz" && safeties[0]) {
    assignments[safeties[0].id] = { type: "blitz", targetId: null };
  }

  if (plan.safetyHelp !== "none" && safeties[0] && assignments[safeties[0].id]?.type !== "blitz") {
    const helpTarget = plan.safetyHelp === "wr1" ? (wr1 || wr2) : plan.safetyHelp === "wr2" ? (wr2 || wr1) : te;
    if (helpTarget) man(safeties[0], helpTarget, "designedSafetyHelp");
  }
  room.aiFullTeamCoverageAssignments = assignments;
}
function getFranchiseCoverageVisuals(room) {
  if (!room?.franchiseFullTeamMode) return [];
  const direction = getDirection(room.possessionTeam, room);
  const assignments = room.aiFullTeamCoverageAssignments || {};
  const qb = getQB(room);
  return getAIDefenders(room, otherTeam(room.possessionTeam)).flatMap(defender => {
    const assignment = assignments[defender.id];
    if (!assignment) return [];
    if (assignment.type === "man") {
      return [{ type: "man", defenderId: defender.id, targetId: assignment.targetId }];
    }
    if (assignment.type === "blitz") {
      return [{ type: "blitz", defenderId: defender.id, targetId: qb?.id || null }];
    }
    if (assignment.type === "spy") return [];
    const near = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X,
      Number(room.lineOfScrimmage || FIELD_START) + direction * 18));
    const far = Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X,
      Number(room.lineOfScrimmage || FIELD_START) + direction * (
        (Number(assignment.depth) || 120) + Math.max(62, (Number(assignment.widthX) || 150) * 0.58)
      )));
    return [{
      type: "zone",
      defenderId: defender.id,
      anchorX: Number(defender.x) || near,
      anchorY: Number(defender.y) || Number(assignment.lane) || 250,
      nearX: near,
      farX: far,
      y1: Math.max(12, (Number(assignment.lane) || 250) - (Number(assignment.widthY) || 90)),
      y2: Math.min(488, (Number(assignment.lane) || 250) + (Number(assignment.widthY) || 90))
    }];
  });
}

function getFullTeamBlockingPlayers(room) {
  const offense = Object.values(room.aiPlayers || {}).filter(player => player.team === room.possessionTeam);
  const linemen = offense.filter(player => player.aiType === "offensiveLine");
  const runningBack = offense.find(player => player.position === "RB");
  const tightEnd = offense.find(player => player.position === "TE");

  // On designed runs, protect the crease with the two OL and (when he stays
  // in) the TE. The RB is the carrier, and WRs release to their routes instead
  // of pinning every linebacker and defensive back at the line.
  if (room.ballCarrierType === "run") {
    const runBlockers = [...linemen];
    if (tightEnd && (!tightEnd.route || tightEnd.aiProtectionRole === "run-block")) runBlockers.push(tightEnd);
    return [...new Map(runBlockers.map(player => [player.id, player])).values()];
  }

  const blockers = [...linemen];
  if (runningBack) blockers.push(runningBack);
  if (tightEnd && (!tightEnd.route || tightEnd.aiProtectionRole === "run-block")) blockers.push(tightEnd);
  return [...new Map(blockers.map(player => [player.id, player])).values()];
}

function assignFullTeamMatchups(room) {
  if (!room?.franchiseFullTeamMode) return;
  const offense = Object.values(room.aiPlayers || {}).filter(player => player.team === room.possessionTeam);
  const defense = getAIDefenders(room, otherTeam(room.possessionTeam));
  const linemen = offense.filter(player => player.aiType === "offensiveLine").sort((a, b) => Number(a.aiSlot || 1) - Number(b.aiSlot || 1));
  const rb = offense.find(player => player.position === "RB") || null;
  const te = offense.find(player => player.position === "TE") || null;
  const defensiveLine = defense.filter(player => player.aiType === "defensiveLine").sort((a, b) => Number(a.y || 250) - Number(b.y || 250));
  const linebackers = defense.filter(player => player.aiType === "linebacker").sort((a, b) => Number(a.y || 250) - Number(b.y || 250));
  const assignmentCounts = new Map();
  room.aiOLAssignments = Object.create(null);
  room.aiOLBlockEngagements = Object.create(null);

  // Each offensive lineman owns one defensive lineman. This avoids both OLs
  // chasing the same rusher and leaving the opposite edge free.
  for (const blocker of linemen) {
    const targetLane = Number(blocker.y) || 250;
    const target = defensiveLine
      .filter(rusher => !assignmentCounts.has(rusher.id))
      .sort((a, b) => Math.abs(Number(a.y || 250) - targetLane) - Math.abs(Number(b.y || 250) - targetLane))[0] ||
      defensiveLine.slice().sort((a, b) => Math.abs(Number(a.y || 250) - targetLane) - Math.abs(Number(b.y || 250) - targetLane))[0];
    if (target) {
      room.aiOLAssignments[blocker.id] = target.id;
      assignmentCounts.set(target.id, (assignmentCounts.get(target.id) || 0) + 1);
    }
  }

  // The RB protects the inside linebacker most likely to threaten the QB.
  if (rb && linebackers.length) {
    const target = linebackers.slice().sort((a, b) =>
      Math.hypot(a.x - rb.x, a.y - rb.y) - Math.hypot(b.x - rb.x, b.y - rb.y)
    )[0];
    room.aiOLAssignments[rb.id] = target.id;
  }
  // If the TE stays in, he chips the opposite linebacker/edge defender.
  if (te && !te.route) {
    const remaining = linebackers.filter(player => player.id !== room.aiOLAssignments[rb?.id]);
    const target = remaining.sort((a, b) =>
      Math.abs(Number(a.y || 250) - Number(te.y || 250)) - Math.abs(Number(b.y || 250) - Number(te.y || 250))
    )[0] || defense.filter(player => player.aiType === "cornerback").sort((a, b) =>
      Math.abs(Number(a.y || 250) - Number(te.y || 250)) - Math.abs(Number(b.y || 250) - Number(te.y || 250))
    )[0];
    if (target) room.aiOLAssignments[te.id] = target.id;
  }

  room.aiFullTeamReceiverAlignment = Object.fromEntries(
    getFullTeamCoverageReceivers(room).map(player => [player.id, { x: player.x, y: player.y }])
  );
  assignFullTeamCoverage(room);
  room.aiRunBlockAssignments = Object.create(null);
}

function assignFullTeamRunBlocking(room) {
  if (!room?.franchiseFullTeamMode) return;
  const lane = clampGameplay(Number(room.fullTeamRunTargetY) || 250, 70, 430);
  const blockers = getFullTeamBlockingPlayers(room)
    .filter(player => player.id !== room.franchiseControlledPlayerId && player.id !== room.ballCarrier)
    .sort((a, b) => a.aiType === "offensiveLine" && b.aiType !== "offensiveLine" ? -1 : b.aiType === "offensiveLine" && a.aiType !== "offensiveLine" ? 1 : (Number(a.aiSlot) || 0) - (Number(b.aiSlot) || 0));
  const defense = getAIDefenders(room, otherTeam(room.possessionTeam));
  const used = new Set();
  room.aiRunBlockAssignments = Object.create(null);

  for (const blocker of blockers) {
    let candidates;
    if (blocker.aiType === "offensiveLine") {
      // The two linemen engage the two defensive linemen, leaving the second
      // level free to read the runner and close the lane.
      candidates = defense.filter(defender => defender.aiType === "defensiveLine" && !used.has(defender.id));
      if (!candidates.length) continue;
    } else if (blocker.position === "TE") {
      // The TE can seal one linebacker at the chosen point of attack. Do not
      // assign WRs to corners/safety: those defenders must remain available
      // to pursue and tackle the runner downfield.
      candidates = defense.filter(defender => defender.aiType === "linebacker" && !used.has(defender.id));
      if (!candidates.length) continue;
    } else {
      continue;
    }

    const target = candidates.sort((a, b) => {
      const score = defender => Math.abs(Number(defender.y || 250) - lane) * 0.78 +
        Math.hypot(Number(defender.x || 0) - Number(blocker.x || 0), Number(defender.y || 250) - Number(blocker.y || 250)) * 0.22;
      return score(a) - score(b);
    })[0];
    if (target) {
      room.aiRunBlockAssignments[blocker.id] = target.id;
      used.add(target.id);
    }
  }
}

function isRusherBlocked(room, rusher, now = Date.now()) {
  if (!room?.franchiseFullTeamMode || !rusher) return false;
  return Object.values(room.aiOLBlockEngagements || {}).some(state =>
    state && state.defenderId === rusher.id && state.held === true && now < (state.holdUntil || 0)
  );
}

function updateFullTeamBlocking(room, now, direction) {
  if (!room?.franchiseFullTeamMode || room.ballInFlight || room.interceptionReturn) return;
  const blockers = getFullTeamBlockingPlayers(room).filter(player =>
    player.id !== room.franchiseControlledPlayerId && player.id !== room.ballCarrier &&
    (room.ballCarrierType !== "run" || player.aiType === "offensiveLine" || player.position === "TE")
  );
  const defenders = getAIDefenders(room, otherTeam(room.possessionTeam));
  const carrier = room.hasCaughtBall ? getPlayer(room, room.ballCarrier) : null;
  const isRunOrCatch = Boolean(carrier && carrier.team === room.possessionTeam);

  for (const blocker of blockers) {
    let rusher = null;
    if (isRunOrCatch) {
      // On designed runs each blocker has a unique front/second-level target.
      // On a completed pass, blockers release toward the nearest defender ahead.
      const assignedId = room.aiRunBlockAssignments?.[blocker.id];
      rusher = assignedId ? getPlayer(room, assignedId) : null;
      if (!rusher || rusher.team === room.possessionTeam) {
        // Designed-run assignments are intentionally limited to OL vs DL and
        // TE vs one LB. Do not silently turn every other eligible player into
        // a blocker via nearest-defender fallback.
        if (room.ballCarrierType === "run") continue;
        const candidates = defenders.filter(defender =>
          (direction === 1 ? defender.x >= carrier.x - 8 : defender.x <= carrier.x + 8)
        );
        rusher = candidates.sort((a, b) =>
          Math.hypot(a.x - blocker.x, a.y - blocker.y) - Math.hypot(b.x - blocker.x, b.y - blocker.y)
        )[0] || null;
      }
    } else {
      const defenderId = room.aiOLAssignments?.[blocker.id];
      rusher = defenderId ? getPlayer(room, defenderId) : null;
    }
    if (!rusher) continue;

    // The blocker stays between the defender and the backfield/QB. Tracking
    // the rusher's leverage point (rather than running to the defender's
    // current center) produces an actual sustained engagement.
    // Meet the rusher at the line instead of allowing the blocker to trail
    // behind him. The target sits just inside the defensive shoulder, keeping
    // the two players visibly engaged without stacking their sprites.
    const targetX = rusher.x - direction * 22;
    const laneOffset = clampGameplay((blocker.y - rusher.y) * 0.08, -5, 5);
    const targetY = rusher.y + laneOffset;
    const blockSkill = getPlayerRating(room, blocker, "blocking", 78);
    const passProtectionRating = getPlayerRating(room, blocker, "passProtection", 78);
    const blockMoveSpeed = clampGameplay(
      3.9 + (blockSkill - 75) * 0.020 + (passProtectionRating - 75) * 0.018,
      3.25, 5.05
    );
    if (Math.hypot(targetX - blocker.x, targetY - blocker.y) > 3) {
      if (moveToward(blocker, targetX, targetY, blockMoveSpeed)) broadcastPlayerMove(room, blocker);
    }

    const gap = Math.hypot(blocker.x - rusher.x, blocker.y - rusher.y);
    const stateKey = blocker.id;
    let state = room.aiOLBlockEngagements?.[stateKey];
    if (!state || state.defenderId !== rusher.id) {
      state = { defenderId: rusher.id, held: false, holdUntil: 0, nextTestAt: 0, inContact: false };
      room.aiOLBlockEngagements[stateKey] = state;
    }

    if (gap <= 36) {
      if (!state.inContact) {
        state.inContact = true;
        state.nextVisualAt = 0;
      }
      if (now >= (state.nextVisualAt || 0)) {
        io.to(room.code).emit("blockEngaged", { blockerId: blocker.id, defenderId: rusher.id, sustained: true });
        state.nextVisualAt = now + 420;
      }
      if (now >= (state.nextTestAt || 0)) {
        const olStrength = getPlayerRating(room, blocker, "strength", 78);
        const olAwareness = getPlayerRating(room, blocker, "awareness", 78);
        const dlRush = getPlayerRating(room, rusher, "passRush", 78);
        const dlBlockShedding = getPlayerRating(room, rusher, "blockShedding", 78);
        const dlTackling = getPlayerRating(room, rusher, "tackling", 78);
        const dlStrength = getPlayerRating(room, rusher, "strength", 78);
        const dlAwareness = getPlayerRating(room, rusher, "awareness", 78);
        const designedRun = room.ballCarrierType === "run";
        const combinedProtection = blockSkill * 0.42 + passProtectionRating * 0.34 + olStrength * 0.16 + olAwareness * 0.08;
        const rushSkill = designedRun
          ? dlBlockShedding * 0.42 + dlTackling * 0.30 + dlStrength * 0.18 + dlAwareness * 0.10
          : dlRush * 0.62 + dlStrength * 0.25 + dlAwareness * 0.13;
        // Run blocks create a crease but are not automatic wins. A defender can
        // shed a block in under a second, especially with strong rush ratings.
        const baseHold = designedRun ? 0.75 : 0.88;
        const holdChance = clampGameplay(
          baseHold + (combinedProtection - rushSkill) * (designedRun ? 0.0055 : 0.011),
          designedRun ? 0.54 : 0.74,
          designedRun ? 0.88 : 0.985
        );
        state.held = Math.random() < holdChance;
        const duration = state.held
          ? (designedRun ? 620 : 1180) + Math.random() * (designedRun ? 260 : 420)
          : 270 + Math.random() * 150;
        state.holdUntil = now + duration;
        state.nextTestAt = state.holdUntil;
      }
    } else if (gap > 62) {
      state.inContact = false;
      state.nextVisualAt = 0;
      state.held = false;
      state.holdUntil = 0;
      state.nextTestAt = Math.min(state.nextTestAt || 0, now + 120);
    }
  }

  // Aggregate engagements after all available blockers have been processed. This
  // prevents one losing double-team partner from clearing another lineman's
  // successful block on the same defender.
  for (const defender of defenders) {
    const activeBlocks = Object.entries(room.aiOLBlockEngagements || {}).filter(([, state]) =>
      state && state.defenderId === defender.id && state.held && now < (state.holdUntil || 0)
    );
    if (activeBlocks.length) {
      defender.blockedUntil = now + 95;
      defender.blockedBy = activeBlocks[0][0];
    } else {
      defender.blockedUntil = 0;
      defender.blockedBy = null;
    }
  }
}

function checkForQuarterbackSack(room, rusher) {
  if (!room?.playStarted || room.playEnded || room.ballInFlight || room.hasCaughtBall || room.interceptionReturn || !rusher) return false;
  if (rusher.team === room.possessionTeam || isRusherBlocked(room, rusher)) return false;
  const qb = getQB(room);
  if (!qb || qb.team !== room.possessionTeam) return false;
  const distance = Math.hypot(rusher.x - qb.x, rusher.y - qb.y);
  if (distance > 29) return false;
  const now = Date.now();
  if (now - (rusher.lastSackAttemptAt || 0) < 360) return false;
  rusher.lastSackAttemptAt = now;

  const rushSkill = getPlayerRating(room, rusher, "passRush", 78) * 0.62 +
    getPlayerRating(room, rusher, "strength", 78) * 0.25 +
    getPlayerRating(room, rusher, "awareness", 78) * 0.13;
  const qbAwareness = getPlayerRating(room, qb, "awareness", 78);
  const positionFactor = Math.max(0, (29 - distance) / 29) * 0.16;
  const sackChance = clampGameplay(0.43 + (rushSkill - qbAwareness) * 0.009 + positionFactor, 0.22, 0.84);
  if (Math.random() < sackChance) {
    room.lastSackPlayerId = rusher.id;
    getPlayerStats(room, rusher.id).sacks = (getPlayerStats(room, rusher.id).sacks || 0) + 1;
    endPlay(room, "sack");
    return true;
  }
  return false;
}

function completeFranchiseCoinToss(room, winner, choice) {
  if (!room || !room.coinTossPending || !["A", "B"].includes(winner)) return false;
  const selected = choice === "defer" ? "defer" : "receive";
  room.coinTossPending = false;
  room.coinTossWinner = winner;
  room.possessionTeam = selected === "receive" ? winner : otherTeam(winner);
  room.secondHalfReceivingTeam = selected === "defer" ? winner : otherTeam(winner);
  resetDriveAt(room, getOwnEnd(room.possessionTeam, room));
  syncRoles(room);
  resetPositions(room);
  if (room.franchiseFullTeamMode && room.possessionTeam !== "A") assignFullTeamCoverage(room);
  io.to(room.code).emit("coinTossResult", {
    winner,
    choice: selected,
    firstPossession: room.possessionTeam,
    secondHalfReceivingTeam: room.secondHalfReceivingTeam
  });
  updateRoom(room);
  startCountdown(room);
  return true;
}

function startCountdown(room) {
  if (room?.franchiseMode && room.coinTossPending) {
    if (!room.coinTossPresented) {
      room.coinTossPresented = true;
      const winner = room.coinTossWinner || (Math.random() < 0.5 ? "A" : "B");
      room.coinTossWinner = winner;
      io.to(room.code).emit("coinTossStart", { winner, userCanChoose: winner === "A" });
      updateRoom(room);
      if (winner !== "A") {
        setTimeout(() => completeFranchiseCoinToss(room, winner, "receive"), 1250);
      }
    }
    return;
  }
  if (room?.halftimePending) return;
  if (
    room.countdownStarted ||
    room.playStarted ||
    room.playEnded ||
    room.driveOver ||
    room.gameOver ||
    room.fieldGoalMode ||
    room.fieldGoalDecisionPending
  ) return;

  if (!allPlayersReady(room)) return;

  if (
    isFieldGoalDecisionEligible(room) &&
    !room.fieldGoalDecisionMade
  ) {
    offerFieldGoalDecision(room);
    return;
  }

  if (room.franchiseFullTeamMode && room.possessionTeam !== "A") {
    room.aiFullTeamPlayCall = chooseAIFullTeamPlayCall(room);
  } else {
    room.aiFullTeamPlayCall = null;
  }
  assignNextAIRoute(room);
  updateRoom(room);

  room.countdownStarted = true;

  let count = 3;

  io.to(room.code).emit("countdownTick", count);
  updateRoom(room);

  room.countdownTimer = setInterval(() => {
    count--;

    if (count > 0) {
      io.to(room.code).emit("countdownTick", count);
    } else {
      clearInterval(room.countdownTimer);
      room.countdownStarted = false;
      startPlay(room);
    }
  }, 1000);
}

function clearRoomTimers(room) {
  clearInterval(room.countdownTimer);
  clearInterval(room.aiTimer);
  clearInterval(room.qbTimer);
  clearTimeout(room.ballTimer);
  clearTimeout(room.nextPlayTimer);
  clearTimeout(room.touchdownTimer);
  clearTimeout(room.introTimer);
  clearTimeout(room.aiFourthDownTimer);
}

function startPlay(room) {
  if (
    room.playStarted ||
    room.playEnded ||
    room.driveOver ||
    room.gameOver ||
    room.fieldGoalDecisionPending ||
    room.fieldGoalMode
  ) return;

  if (!allPlayersReady(room)) return;

  resetPositions(room);

  room.hasStartedGame = true;
  room.playEnded = false;
  room.playStarted = true;
  room.blockEngagements = {};
  // Lock every AI cornerback to one receiver at the snap. Assignments are
  // based on the stable receiver/CB ordering, not distance or route position,
  // so crossing routes cannot trigger a mid-play matchup swap.
  room.aiCBAssignments = Object.create(null);
  room.aiFullTeamCoverageAssignments = Object.create(null);
  room.aiOLAssignments = Object.create(null);
  room.aiOLBlockEngagements = Object.create(null);
  const receiversAtSnap = getReceivers(room);
  const cornerbacksAtSnap = getAICornerbacks(room, otherTeam(room.possessionTeam))
    .slice()
    .sort((a, b) => Number(a.y || 250) - Number(b.y || 250));
  // Assign coverage from the actual pre-snap alignment. Each CB gets the
  // nearest unassigned outside receiver in his lane, once, at the snap.
  // The assignment is then immutable for the play, even when routes cross.
  const alignedReceivers = (room.franchiseFullTeamMode
    ? receiversAtSnap.filter(receiver => receiver.position === "WR")
    : receiversAtSnap)
    .slice()
    .sort((a, b) => Number(a.y || 250) - Number(b.y || 250));
  const unassignedReceivers = [...alignedReceivers];
  for (const cornerback of cornerbacksAtSnap) {
    if (room.franchiseFullTeamMode && cornerback.id === room.franchiseControlledPlayerId) continue;
    if (unassignedReceivers.length === 0) break;
    let bestIndex = 0;
    let bestGap = Infinity;
    for (let i = 0; i < unassignedReceivers.length; i++) {
      const gap = Math.abs(Number(unassignedReceivers[i].y || 250) - Number(cornerback.y || 250));
      if (gap < bestGap) {
        bestGap = gap;
        bestIndex = i;
      }
    }
    const [receiver] = unassignedReceivers.splice(bestIndex, 1);
    if (receiver) room.aiCBAssignments[cornerback.id] = receiver.id;
  }
  if (room.franchiseFullTeamMode) assignFullTeamMatchups(room);
  room.playHighlightStartIndex = Array.isArray(room.gameHighlights)
    ? room.gameHighlights.length
    : 0;
  room.currentPlayHighlights = [];
  room.hasCaughtBall = false;
  room.ballInFlight = false;
  room.ballCarrier = null;
  room.ballCarrierType = null;
  room.ballPosition = null;
  room.passTarget = null;
  room.passTargetReceiverId = null;
  room.fieldGoalDecisionMade = false;
  room.currentPass = null;
  room.lastCompletion = null;
  room.ballCarrierType = null;

  const fullTeamPlayCall = getCurrentFullTeamPlayCall(room);
  room.currentPlayCall = fullTeamPlayCall.label;
  room.currentPlayType = "pass";

  // Every standard passing play starts with the QB selected, even if the
  // previous snap automatically switched control to the running back.
  if (room.franchiseFullTeamMode && room.possessionTeam === "A" && fullTeamPlayCall.id === "pass") {
    const quarterback = getQB(room);
    if (quarterback) {
      room.franchiseControlledPlayerId = quarterback.id;
      const controlNotice = {
        success: true,
        id: quarterback.id,
        name: getPlayerStatName(room, quarterback.id),
        role: "QB"
      };
      for (const human of Object.values(room.players || {})) {
        if (human.team === "A") io.to(human.id).emit("franchiseControlChanged", controlNotice);
      }
    }
  }
  room.runDefenseReactUntil = 0;
  if (room.franchiseFullTeamMode && fullTeamPlayCall.id !== "pass") {
    const runningBack = Object.values(room.aiPlayers || {}).find(player =>
      player.team === room.possessionTeam && player.position === "RB"
    );
    const runner = fullTeamPlayCall.id === "qb-option" ? getQB(room) : runningBack || getQB(room);
    if (runner) {
      room.hasCaughtBall = true;
      room.ballCarrier = runner.id;
      room.ballCarrierType = "run";
      room.currentPlayType = "run";
      room.ballInFlight = false;
      room.ballPosition = null;
      room.fullTeamRunTargetY = fullTeamPlayCall.id === "outside-run"
        ? (Math.random() < 0.5 ? 112 : 388)
        : 250;
      room.runDefenseReactUntil = Date.now() + 420;
      room.aiPassAt = 0;
      assignFullTeamRunBlocking(room);

      // On designed RB runs, take control of the runner automatically so the
      // user is not left steering a receiver or quarterback while the back
      // advances into the line. QB Option remains QB-controlled.
      if (room.franchiseFullTeamMode && room.possessionTeam === "A") {
        room.franchiseControlledPlayerId = runner.id;
        const controlNotice = {
          success: true,
          id: runner.id,
          name: getPlayerStatName(room, runner.id),
          role: runner.position || "RB"
        };
        for (const human of Object.values(room.players || {})) {
          if (human.team === "A") io.to(human.id).emit("franchiseControlChanged", controlNotice);
        }
      }
    }
  }

  // Give the AI receiver time to run its route before the automatic QB throws.
  if (!room.hasCaughtBall) room.aiPassAt = Date.now() + AI_QB_THROW_DELAY_MS;
  room.aiCBReactUntil = Date.now() + getAIReactionDelay(room);

  syncRoles(room);

  io.to(room.code).emit("clearBall");
  io.to(room.code).emit("playStarted", roomInfo(room));
  if (room.ballCarrierType === "run" && room.ballCarrier) {
    const runner = getPlayer(room, room.ballCarrier);
    io.to(room.code).emit("runStarted", {
      runnerId: room.ballCarrier,
      runnerName: getPlayerStatName(room, room.ballCarrier),
      playCall: fullTeamPlayCall.label
    });
  }

  if (isClassic(room) || room.hasCaughtBall) {
    clearQBTimer(room);
    if (isClassic(room)) room.qbTimeLeft = null;
    io.to(room.code).emit("qbClock", room.qbTimeLeft);
  } else {
    startQBTimer(room);
  }

  updateRoom(room);
}

function calculateLeadTarget(receiver, startX, startY, bullet = false) {
  const speed = (bullet ? BULLET_SPEED : BALL_SPEED) *
    1000 / BALL_UPDATE_RATE;

  let vx = receiver.vx || 0;
  let vy = receiver.vy || 0;

  if (Date.now() - (receiver.lastMoveAt || 0) > 150) {
    vx = 0;
    vy = 0;
  }

  let flightTime = Math.hypot(
    receiver.x - startX,
    receiver.y - startY
  ) / speed;

  flightTime = Math.min(flightTime, 1.5);

  let targetX = receiver.x;
  let targetY = receiver.y;

  for (let i = 0; i < 3; i++) {
    targetX = receiver.x + vx * flightTime;
    targetY = receiver.y + vy * flightTime;

    targetX = Math.max(
      FIELD_MIN_X,
      Math.min(FIELD_MAX_X, targetX)
    );

    targetY = Math.max(20, Math.min(480, targetY));

    flightTime = Math.hypot(
      targetX - startX,
      targetY - startY
    ) / speed;
  }

  return { x: targetX, y: targetY };
}

function checkForInterception(room, target) {
  for (const defender of getDefenders(room)) {
    const distance = Math.hypot(
      defender.x - target.x,
      defender.y - target.y
    );

    if (distance <= INTERCEPTION_DISTANCE) {
      let chance = 0.35;

      if (distance <= 17) chance = 0.65;
      if (distance <= 10) chance = 0.85;

      if (Math.random() < chance) return defender;
    }
  }

  return null;
}

function chooseCatchStyle(target, receiverDistance, contested = false) {
  if (contested) return Math.random() < 0.56 ? "high-point" : "body-catch";
  if (receiverDistance >= 21 && Math.random() < 0.58) return "dive";
  if (target.y <= 58 || target.y >= 442) return "sideline";
  return "secure";
}

// Resolve a pass where a receiver and defender arrive near the same spot.
// Catch animations vary with leverage and field position; the outcome still
// uses the existing rating-based contest rather than an automatic catch.
function resolvePassAtTarget(room, target, passerId = null) {
  const passer = passerId ? getPlayer(room, passerId) : null;
  const passerRatings = passer ? (getFranchisePlayerRatings(room, passer) || {}) : {};
  const fieldVisionMultiplier = passerRatings.signatureAbilityId === "field-vision" ? 0.90 : 1;
  // A back assigned to stay in pass protection is not an eligible checkdown
  // or catch target until the play call releases him into a route.
  const receivers = getAIQBPassTargets(room, getReceivers(room));
  const defenders = getDefenders(room);

  const closestReceiver = receivers
    .map(player => ({
      player,
      distance: Math.hypot(player.x - target.x, player.y - target.y)
    }))
    .filter(entry => entry.distance <= CATCH_DISTANCE)
    .sort((a, b) => a.distance - b.distance)[0];

  const closestDefender = defenders
    .map(player => ({
      player,
      distance: Math.hypot(player.x - target.x, player.y - target.y)
    }))
    .filter(entry => entry.distance <= 42)
    .sort((a, b) => a.distance - b.distance)[0];

  if (closestReceiver && closestDefender) {
    const receiverRatings = getFranchisePlayerRatings(room, closestReceiver.player) || {};
    const defenderRatings = getFranchisePlayerRatings(room, closestDefender.player) || {};
    const receiverPosition = String(closestReceiver.player.position || "WR").toUpperCase();
    const receiverSkill =
      (Number(receiverRatings.catching) || 80) * 0.50 +
      (Number(receiverRatings.routeRunning) || 80) * 0.18 +
      (Number(receiverRatings.release) || 80) * 0.14 +
      (Number(receiverRatings.awareness) || 80) * 0.10 +
      (receiverPosition === "TE" ? ((Number(receiverRatings.strength) || 80) * 0.05 + (Number(receiverRatings.blocking) || 80) * 0.03) : 0) +
      (receiverPosition === "RB" ? ((Number(receiverRatings.carrying) || 80) * 0.04 + (Number(receiverRatings.vision) || 80) * 0.04) : 0) +
      (receiverRatings.signatureAbilityId === "sure-hands" ? 3.6 : receiverRatings.signatureAbilityId === "box-out" ? 2.8 : receiverRatings.signatureAbilityId === "quick-cuts" ? 1.8 : 0);
    const defenderSkill =
      (Number(defenderRatings.coverage) || 80) * 0.34 +
      (Number(defenderRatings.reaction) || 80) * 0.26 +
      (Number(defenderRatings.ballSkills) || 80) * 0.30 +
      (Number(defenderRatings.awareness) || 80) * 0.10 +
      (defenderRatings.signatureAbilityId === "mirror-match" ? 2.8 : defenderRatings.signatureAbilityId === "zone-eyes" ? 2.1 : 0);

    // The receiver's leverage at the catch point matters, but ratings can
    // shift the result without making any one player automatic.
    const positioningDifference = closestDefender.distance - closestReceiver.distance;
    const skillDifference = receiverSkill - defenderSkill;
    const catchChance = clampGameplay(
      0.51 + positioningDifference * 0.0065 + skillDifference * 0.0022,
      0.34,
      0.73
    );
    const interceptionChance = Math.min(
      1 - catchChance - 0.06,
      clampGameplay(
        0.13 + (defenderSkill - receiverSkill) * 0.0018 - positioningDifference * 0.0013 +
          (closestDefender.distance <= 18 ? 0.045 : 0) +
          (defenderRatings.signatureAbilityId === "ball-hawk" ? 0.018 : 0),
        0.07,
        0.27
      ) * fieldVisionMultiplier
    );
    const roll = Math.random();

    if (roll < catchChance) {
      return {
        caughtBy: closestReceiver.player,
        interceptor: null,
        deflected: false,
        contested: true,
        catchStyle: chooseCatchStyle(target, closestReceiver.distance, true)
      };
    }

    if (roll < catchChance + interceptionChance) {
      return {
        caughtBy: null,
        interceptor: closestDefender.player,
        deflected: false,
        contested: true
      };
    }

    // A defender can play through the receiver's hands without securing a pick.
    return {
      caughtBy: null,
      interceptor: null,
      deflected: true,
      deflector: closestDefender.player,
      deflectionType: Math.random() < 0.62 ? "swat" : "tip",
      contested: true
    };
  }

  if (closestReceiver) {
    return {
      caughtBy: closestReceiver.player,
      interceptor: null,
      deflected: false,
      contested: false,
      catchStyle: chooseCatchStyle(target, closestReceiver.distance, false)
    };
  }

  return {
    caughtBy: null,
    interceptor: checkForInterception(room, target),
    deflected: false,
    contested: false
  };
}

function findDownfieldBlocker(room, carrier, defender) {
  if (!carrier || !defender || room.interceptionReturn) return null;
  const blockers = getReceivers(room).filter(player =>
    player.id !== carrier.id && player.team === carrier.team
  );
  if (!blockers.length) return null;

  const dx = carrier.x - defender.x;
  const dy = carrier.y - defender.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1) return null;

  for (const blocker of blockers) {
    const bx = blocker.x - defender.x;
    const by = blocker.y - defender.y;
    const projection = (bx * dx + by * dy) / lengthSquared;
    if (projection < 0.16 || projection > 0.88) continue;
    const closestX = defender.x + projection * dx;
    const closestY = defender.y + projection * dy;
    const laneGap = Math.hypot(blocker.x - closestX, blocker.y - closestY);
    const defenderGap = Math.hypot(blocker.x - defender.x, blocker.y - defender.y);
    if (laneGap > 21 || defenderGap > 58) continue;

    const ratings = getFranchisePlayerRatings(room, blocker) || {};
    const blockSkill =
      (Number(ratings.release) || 78) * 0.55 +
      (Number(ratings.routeRunning) || 78) * 0.45;
    const abilityBlockBonus = ratings.signatureAbilityId === "box-out" ? 3.5 : 0;
    const leverage = clampGameplay(0.28 + (blockSkill + abilityBlockBonus - 75) * 0.007, 0.12, 0.55);
    return { player: blocker, leverage };
  }
  return null;
}


function checkForTackle(room) {
  if (
    !room.playStarted ||
    room.playEnded ||
    !room.hasCaughtBall ||
    !room.ballCarrier
  ) return;

  const carrier = getPlayer(room, room.ballCarrier);
  if (!carrier) return;

  // Keep the entire play frozen while the interception announcement is visible.
  if (
    room.interceptionReturn &&
    Date.now() < (room.interceptionPauseUntil || 0)
  ) {
    return;
  }

  const direction = getDirection(room.possessionTeam, room);
  const targetEnd = getTargetEnd(room.possessionTeam, room);

  if (
    (direction === 1 && carrier.x >= targetEnd) ||
    (direction === -1 && carrier.x <= targetEnd)
  ) {
    endPlay(room, "touchdown");
    return;
  }

  const tackleCheckNow = Date.now();
  for (const defender of getDefenders(room)) {
    // A defender who is currently being held by an OL/TE block cannot also
    // make a tackle through that block. Previously the movement code honored
    // the engagement, but the tackle check still let the blocked defender
    // stop the runner, making successful run blocks feel meaningless.
    if ((defender.blockedUntil && tackleCheckNow < defender.blockedUntil) ||
        isRusherBlocked(room, defender, tackleCheckNow)) continue;
    const distance = Math.hypot(defender.x - carrier.x, defender.y - carrier.y);
    const blocker = findDownfieldBlocker(room, carrier, defender);
    if (blocker) {
      if (!room.blockEngagements) room.blockEngagements = {};
      const blockKey = `${carrier.id}:${defender.id}:${blocker.player.id}`;
      if (!room.blockEngagements[blockKey]) {
        room.blockEngagements[blockKey] = true;
        io.to(room.code).emit("blockEngaged", {
          blockerId: blocker.player.id,
          defenderId: defender.id
        });
      }
    }
    // A teammate in the defender's pursuit lane can shield the carrier and
    // force the tackler to get closer before the tackle is completed.
    const runCarrier = room.ballCarrierType === "run" && String(carrier.position || "").toUpperCase() === "RB";
    const baseTackleRadius = runCarrier ? TACKLE_DISTANCE * 0.82 : TACKLE_DISTANCE;
    const tackleRadius = blocker
      ? baseTackleRadius * (0.88 - blocker.leverage * 0.42)
      : baseTackleRadius;
    if (distance <= tackleRadius) {
      const carrierRatings = getFranchisePlayerRatings(room, carrier) || {};
      const defenderRatings = getFranchisePlayerRatings(room, defender) || {};
      const carrierPosition = String(carrier.position || "").toUpperCase();
      const baseBreakTackle = getPlayerRating(room, carrier, "breakTackle", getPlayerRating(room, carrier, "strength", 76));
      const breakTackle = carrierPosition === "RB"
        ? baseBreakTackle * 0.68 + getPlayerRating(room, carrier, "carrying", 78) * 0.18 + getPlayerRating(room, carrier, "vision", 78) * 0.14
        : baseBreakTackle;
      const tackling = getPlayerRating(room, defender, "tackling", 78);
      const tackleChance = runCarrier
        ? clampGameplay(0.68 + (tackling - breakTackle) * 0.0085, 0.36, 0.88)
        : clampGameplay(0.72 + (tackling - breakTackle) * 0.009, 0.40, 0.92);
      const now = Date.now();
      if (now - (defender.lastTackleAttemptAt || 0) < 260) continue;
      defender.lastTackleAttemptAt = now;
      if (Math.random() > tackleChance) {
        if (carrierRatings.signatureAbilityId === "box-out" || carrier.position === "RB") {
          carrier.visualReaction = "stumble";
          carrier.visualReactionUntil = now + 260;
        }
        continue;
      }
      getPlayerStats(room, defender.id).tackles++;
      room.lastTacklerId = defender.id;
      recordGameHighlight(room, {
        type: "tackle",
        team: defender.team || otherTeam(room.possessionTeam),
        playerName: getPlayerStatName(room, defender.id),
        playerId: defender.id,
        detail: `${getPlayerStatName(room, defender.id)} brought down ${getPlayerStatName(room, carrier.id)}${blocker ? ` after working around ${getPlayerStatName(room, blocker.player.id)}'s block` : ""}.`,
        priority: 18
      });
      endPlay(room, "tackled");
      return;
    }
  }
}

function resetDriveAt(room, spot) {
  room.down = 1;

  room.lineOfScrimmage = Math.max(
    FIELD_START,
    Math.min(FIELD_END, spot)
  );

  room.midfieldReached = hasReachedMidfield(
    room.possessionTeam,
    room.lineOfScrimmage,
    room
  );

  const target = room.midfieldReached
    ? getTargetEnd(room.possessionTeam, room)
    : MIDFIELD;

  room.yardsToGo = Math.max(
    1,
    Math.ceil(
      Math.abs(target - room.lineOfScrimmage) / PIXELS_PER_YARD
    )
  );

  room.driveOver = false;
  room.playStarted = false;
  room.playEnded = false;
  room.countdownStarted = false;
  room.hasCaughtBall = false;
  room.ballInFlight = false;
  room.ballCarrier = null;
  room.ballCarrierType = null;
  room.ballPosition = null;
  room.passTarget = null;
  room.interceptionSpot = null;
  room.currentPass = null;
  room.lastCompletion = null;
  room.interceptionReturn = false;
  room.returningTeam = null;
  room.interceptionOffense = null;
  room.interceptionReturnStartedAt = 0;
  room.interceptionPauseUntil = 0;
  room.fieldGoalDecisionPending = false;
  room.fieldGoalMode = false;
  room.fieldGoalDecisionMade = false;
  room.fieldGoalDistance = 0;
  room.aiFullTeamPlayCall = null;
}

const EMPTY_PLAYER_STATS = {
  tackles: 0,
  catches: 0,
  receivingYards: 0,
  passingYards: 0,
  rushingAttempts: 0,
  rushingYards: 0,
  rushingTouchdowns: 0,
  defensiveInterceptions: 0,
  sacks: 0,
  qbInterceptions: 0,
  passingTouchdowns: 0,
  receivingTouchdowns: 0
};

function getPlayerStats(room, playerId) {
  if (!room.playerStats) room.playerStats = {};
  if (!room.playerStats[playerId]) {
    room.playerStats[playerId] = { ...EMPTY_PLAYER_STATS };
  }
  return room.playerStats[playerId];
}

function getPlayerStatName(room, playerId) {
  if (playerId === "AUTO_QB") return "AI Quarterback";
  if (playerId === "AUTO_QB_A") {
    return room.franchiseRosterNames?.A?.qb || "AI Quarterback";
  }
  if (playerId === "AUTO_QB_B") {
    return room.franchiseRosterNames?.B?.qb || "AI Quarterback";
  }

  const human = room.players[playerId];
  if (human) {
    if (room.careerMode && human.isCareerPlayer) {
      return room.careerPlayerName || room.chatNames[playerId] || "Career Player";
    }
    if (room.franchiseMode && human.team === "A") {
      if (room.interceptionReturn && room.ballCarrier === playerId) {
        return room.franchiseDefensePlayerName || room.franchiseOffensePlayerName || "Player";
      }
      const activeRole = getEffectiveRole(room, human);
      if (activeRole === "cb") {
        const isOffenseWRChasingPick =
          room.interceptionReturn &&
          room.interceptionOffense === "A" &&
          human.offensiveRole === "wr";
        return room.franchiseDefensePlayerName ||
          (isOffenseWRChasingPick ? room.franchiseOffensePlayerName : "Player");
      }
      if (activeRole === "qb" || activeRole === "wr") return room.franchiseOffensePlayerName || "Player";
      return room.franchiseOffensePlayerName || room.franchiseDefensePlayerName || "Player";
    }
    return room.chatNames[playerId] || `Player ${human.joinOrder + 1}`;
  }

  const ai = room.aiPlayers[playerId];
  if (ai) {
    if (ai.name) return ai.name;
    return `${ai.position || (ai.aiType === "receiver" ? "WR" : "DEFENDER")} ${ai.name || "Player"} (Team ${ai.team})`;
  }

  return "Player";
}

function recordGameHighlight(room, highlight) {
  if (!room || !highlight) return null;
  if (!Array.isArray(room.gameHighlights)) room.gameHighlights = [];

  const storedHighlight = {
    type: String(highlight.type || "play"),
    team: highlight.team || "-",
    playerName: highlight.playerName || "",
    playerId: highlight.playerId || null,
    playerIds: Array.isArray(highlight.playerIds)
      ? [...new Set(highlight.playerIds.filter(Boolean))]
      : (highlight.playerId ? [highlight.playerId] : []),
    detail: String(highlight.detail || "A big play in the game."),
    yards: Number.isFinite(Number(highlight.yards)) ? Number(highlight.yards) : 0,
    priority: Number.isFinite(Number(highlight.priority)) ? Number(highlight.priority) : 0
  };

  room.gameHighlights.push(storedHighlight);
  if (Array.isArray(room.currentPlayHighlights)) {
    room.currentPlayHighlights.push(storedHighlight);
  }

  // Keep the postgame package focused on the most recent meaningful moments.
  if (room.gameHighlights.length > 24) room.gameHighlights.shift();
  return storedHighlight;
}

function getPlayerStatPosition(room, playerId) {
  if (playerId === "AUTO_QB" || playerId === "AUTO_QB_A" || playerId === "AUTO_QB_B") return "QB";
  const human = room.players?.[playerId];
  if (human) {
    if (room.careerMode && human.isCareerPlayer) {
      return String(room.careerPlayerPosition || human.careerPosition || "PLAYER").toUpperCase();
    }
    if (room.franchiseMode && human.team === "A") {
      if (["qb", "wr"].includes(room.franchiseOffensePlayerRole)) {
        return room.franchiseOffensePlayerRole.toUpperCase();
      }
      if (room.franchiseDefensePlayerName) return "CB";
    }
    if (human.offensiveRole === "alltimeqb" || human.offensiveRole === "qb") return "QB";
    if (human.offensiveRole === "wr") return "WR";
    if (human.offensiveRole === "cb") return "CB";
    return String(getEffectiveRole(room, human) || "PLAYER").toUpperCase();
  }
  const ai = room.aiPlayers?.[playerId];
  if (ai?.position) return String(ai.position).toUpperCase();
  if (ai?.aiType === "receiver") return "WR";
  if (ai?.aiType === "cornerback") return "CB";
  return "PLAYER";
}

function buildGameStats(room) {
  const ids = new Set([
    ...Object.keys(room.players),
    ...Object.keys(room.aiPlayers),
    ...Object.keys(room.playerStats || {})
  ]);
  const rows = [];

  for (const playerId of ids) {
    const stats = {
      ...EMPTY_PLAYER_STATS,
      ...(room.playerStats?.[playerId] || {})
    };
    const human = room.players[playerId];
    const ai = room.aiPlayers[playerId];

    if (room.franchiseMode && human && human.team === "A") {
      const offenseRole = room.franchiseOffensePlayerRole;
      const offenseName = room.franchiseOffensePlayerName;
      const defenseName = room.franchiseDefensePlayerName;

      // Franchise controls one on-field avatar, but that avatar can represent
      // a selected QB/WR on offense and a different CB on defense. Split the
      // box-score rows so defensive activity can never label QB passing stats.
      if (["qb", "wr"].includes(offenseRole) && offenseName) {
        const offenseStats = { ...EMPTY_PLAYER_STATS };
        offenseStats.gamesPlayed = 1;
        if (offenseRole === "qb") {
          offenseStats.passingYards = stats.passingYards;
          offenseStats.rushingYards = stats.rushingYards;
          offenseStats.rushingTouchdowns = stats.rushingTouchdowns;
          offenseStats.qbInterceptions = stats.qbInterceptions;
          offenseStats.passingTouchdowns = stats.passingTouchdowns;
        } else {
          offenseStats.catches = stats.catches;
          offenseStats.receivingYards = stats.receivingYards;
          offenseStats.receivingTouchdowns = stats.receivingTouchdowns;
        }
        rows.push({
          id: room.franchiseOffensePlayerId || `FRANCHISE_OFFENSE_${playerId}`,
          playerId: room.franchiseOffensePlayerId || `FRANCHISE_OFFENSE_${playerId}`,
          name: offenseName,
          team: "A",
          position: offenseRole.toUpperCase(),
          careerPlayer: false,
          ...offenseStats
        });
      }

      if (defenseName) {
        const defenseStats = { ...EMPTY_PLAYER_STATS };
        defenseStats.gamesPlayed = 1;
        defenseStats.tackles = stats.tackles;
        defenseStats.defensiveInterceptions = stats.defensiveInterceptions;
        rows.push({
          id: room.franchiseDefensePlayerId || `FRANCHISE_DEFENSE_${playerId}`,
          playerId: room.franchiseDefensePlayerId || `FRANCHISE_DEFENSE_${playerId}`,
          name: defenseName,
          team: "A",
          position: "CB",
          careerPlayer: false,
          ...defenseStats
        });
      }
      continue;
    }

    const team = human?.team || ai?.team ||
      (playerId === "AUTO_QB_A" ? "A" : playerId === "AUTO_QB_B" ? "B" : playerId === "AUTO_QB" ? "AI" : "-");
    rows.push({
      id: playerId,
      playerId,
      name: getPlayerStatName(room, playerId),
      team,
      position: getPlayerStatPosition(room, playerId),
      careerPlayer: Boolean(human?.isCareerPlayer),
      ...stats
    });
  }

  return rows.sort((a, b) => {
    if (a.team !== b.team) return String(a.team).localeCompare(String(b.team));
    return String(a.name).localeCompare(String(b.name));
  });
}

async function persistCareerResults(room) {
  if (!pool || !room || room.careerResultsSaved) return;

  const eligiblePlayers = Object.values(room.players).filter(player =>
    player.accountUserId && (player.team === "A" || player.team === "B")
  );
  if (!eligiblePlayers.length) {
    room.careerResultsSaved = true;
    return;
  }

  if (room.careerSavePromise) return room.careerSavePromise;

  room.careerSavePromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      for (const player of eligiblePlayers) {
        const userId = player.accountUserId;
        const playerName = cleanChatName(room.chatNames[player.id]) || "Player";
        const appearance = sanitizeAppearance(player.appearance);
        const stats = {
          ...EMPTY_PLAYER_STATS,
          ...getPlayerStats(room, player.id)
        };
        const outcome = room.gameWinner === "TIE"
          ? "tie"
          : room.gameWinner === player.team
            ? "win"
            : "loss";
        const teamScore = player.team === "A" ? room.teamAScore : room.teamBScore;
        const opponentScore = player.team === "A" ? room.teamBScore : room.teamAScore;

        const inserted = await client.query(
          `INSERT INTO public.player_game_results
             (game_id, user_id, game_mode, player_name, team, outcome,
              team_score, opponent_score, stats)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           ON CONFLICT (game_id, user_id) DO NOTHING
           RETURNING user_id`,
          [
            room.gameId,
            userId,
            room.gameMode || "full",
            playerName,
            player.team,
            outcome,
            teamScore,
            opponentScore,
            JSON.stringify(stats)
          ]
        );

        // The unique game/user key prevents a reconnect or repeated finish event
        // from counting the same completed game twice.
        if (inserted.rowCount === 0) continue;

        await client.query(
          `INSERT INTO public.player_profiles
             (user_id, display_name, appearance, games_played, wins, losses, ties,
              tackles, catches, receiving_yards, passing_yards,
              defensive_interceptions, passing_interceptions,
              passing_touchdowns, receiving_touchdowns)
           VALUES ($1, $2, $3::jsonb, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (user_id) DO UPDATE SET
             display_name = CASE
               WHEN EXCLUDED.display_name <> 'Player' THEN EXCLUDED.display_name
               ELSE public.player_profiles.display_name
             END,
             appearance = EXCLUDED.appearance,
             games_played = public.player_profiles.games_played + 1,
             wins = public.player_profiles.wins + EXCLUDED.wins,
             losses = public.player_profiles.losses + EXCLUDED.losses,
             ties = public.player_profiles.ties + EXCLUDED.ties,
             tackles = public.player_profiles.tackles + EXCLUDED.tackles,
             catches = public.player_profiles.catches + EXCLUDED.catches,
             receiving_yards = public.player_profiles.receiving_yards + EXCLUDED.receiving_yards,
             passing_yards = public.player_profiles.passing_yards + EXCLUDED.passing_yards,
             defensive_interceptions = public.player_profiles.defensive_interceptions + EXCLUDED.defensive_interceptions,
             passing_interceptions = public.player_profiles.passing_interceptions + EXCLUDED.passing_interceptions,
             passing_touchdowns = public.player_profiles.passing_touchdowns + EXCLUDED.passing_touchdowns,
             receiving_touchdowns = public.player_profiles.receiving_touchdowns + EXCLUDED.receiving_touchdowns,
             updated_at = NOW()`,
          [
            userId,
            playerName,
            JSON.stringify(appearance),
            outcome === "win" ? 1 : 0,
            outcome === "loss" ? 1 : 0,
            outcome === "tie" ? 1 : 0,
            stats.tackles,
            stats.catches,
            stats.receivingYards,
            stats.passingYards,
            stats.defensiveInterceptions,
            stats.qbInterceptions,
            stats.passingTouchdowns,
            stats.receivingTouchdowns
          ]
        );
      }

      await client.query("COMMIT");
      room.careerResultsSaved = true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })();

  try {
    await room.careerSavePromise;
  } finally {
    room.careerSavePromise = null;
  }
}

function creditPassingTouchdown(room, carrierId) {
  const completion = room.lastCompletion;
  if (!completion || completion.receiverId !== carrierId) return;

  getPlayerStats(room, completion.passerId).passingTouchdowns++;
  getPlayerStats(room, completion.receiverId).receivingTouchdowns++;
  room.lastCompletion = null;
}

async function finishGame(room) {
  room.gameOver = true;
  room.driveOver = true;
  room.playStarted = false;
  room.playEnded = true;
  room.fieldGoalDecisionPending = false;
  room.fieldGoalMode = false;

  room.gameWinner =
    room.teamAScore > room.teamBScore ? "A" :
    room.teamBScore > room.teamAScore ? "B" : "TIE";

  clearQBTimer(room);
  clearInterval(room.countdownTimer);

  try {
    // Franchise/Player Career saves own their season statistics locally.
    // Only multiplayer games update the account-wide career totals.
    if (!room.careerMode) await persistCareerResults(room);
  } catch (error) {
    console.error("[career stats] Could not save completed game:", error.message);
  }

  io.to(room.code).emit("gameOver", {
    winner: room.gameWinner,
    teamAScore: room.teamAScore,
    teamBScore: room.teamBScore,
    stats: buildGameStats(room),
    highlights: Array.isArray(room.gameHighlights) ? room.gameHighlights : []
  });

  updateRoom(room);
}

async function beginNextPossession(room, spot, options = {}) {
  if (room.gameOver) return;

  const previousTeam = options.completedPossessionTeam || room.possessionTeam;
  const nextTeam = options.nextPossessionTeam || otherTeam(previousTeam);

  if (isClassic(room)) {
    room.possessionTeam = nextTeam;
    room.driveOver = false;

    resetDriveAt(room, spot);
    syncRoles(room);

    for (const player of Object.values(room.players)) {
      player.ready = true;
    }

    io.to(room.code).emit("possessionChange", {
      possessionTeam: room.possessionTeam,
      quarter: room.quarter,
      overtime: false,
      overtimeNumber: 0,
      offenseDirection: getDirection(room.possessionTeam, room),
      lineOfScrimmage: room.lineOfScrimmage,
      down: room.down,
      yardsToGo: room.yardsToGo,
      midfieldReached: room.midfieldReached,
      gameMode: room.gameMode
    });

    resetPositions(room);
    updateRoom(room);
    return;
  }

  room.possessionsCompleted[previousTeam] = true;

  if (
    room.possessionsCompleted.A &&
    room.possessionsCompleted.B
  ) {
    if (!room.overtime && room.quarter < 4) {
      const endingQuarter = room.quarter;
      room.quarter++;
      room.possessionsCompleted = { A: false, B: false };
      // A return that ends the period still belongs to the team that made
      // the interception. Normal period starts continue to open with Team A.
      const openingTeam = endingQuarter === 2
        ? (room.secondHalfReceivingTeam || options.nextPossessionTeam || "A")
        : (options.nextPossessionTeam || "A");
      room.possessionTeam = openingTeam;

      // GRIDIRON's halftime is a tactical intermission, not a clock-based wait.
      if (endingQuarter === 2 && room.franchiseMode) {
        room.halftimePending = true;
        room.halftimeComplete = false;
        room.halftimeResumeSpot = options.postTouchdown ? getOwnTen(openingTeam, room) : getOwnEnd(openingTeam, room);
        room.driveOver = true;
        room.playStarted = false;
        room.playEnded = false;
        room.countdownStarted = false;
        room.fieldGoalDecisionPending = false;
        syncRoles(room);
        io.to(room.code).emit("halftimePresentation", {
          teamAScore: room.teamAScore,
          teamBScore: room.teamBScore,
          possessionTeam: openingTeam,
          receivingTeam: openingTeam,
          quarter: 2,
          homeTeam: room.franchiseHomeTeam || "A",
          gamePlan: room.franchiseGamePlan || {},
          defensivePlan: room.franchiseDefensivePlan || {}
        });
        updateRoom(room);
        return;
      }

      // On a pick-return that ends Q1 or Q3, keep the return tackle spot.
      if (!options.interceptionReturn) {
        spot = options.postTouchdown ? getOwnTen(openingTeam, room) : getOwnEnd(openingTeam, room);
      } else {
        spot = Math.max(FIELD_START, Math.min(FIELD_END, spot));
      }
    } else if (!room.overtime) {
      if (room.teamAScore !== room.teamBScore) {
        await finishGame(room);
        return;
      }

      room.overtime = true;
      room.overtimeNumber = 1;
      room.possessionsCompleted = { A: false, B: false };
      const openingTeam = options.nextPossessionTeam || "A";
      room.possessionTeam = openingTeam;
      spot = options.interceptionReturn
        ? Math.max(FIELD_START, Math.min(FIELD_END, spot))
        : getOwnEnd(openingTeam, room);
    } else {
      if (room.teamAScore !== room.teamBScore) {
        await finishGame(room);
        return;
      }

      room.overtimeNumber++;
      room.possessionsCompleted = { A: false, B: false };
      const openingTeam = options.nextPossessionTeam || "A";
      room.possessionTeam = openingTeam;
      spot = getOwnEnd(openingTeam, room);
    }
  } else {
    room.possessionTeam = nextTeam;
  }

  room.driveOver = false;

  resetDriveAt(room, spot);
  syncRoles(room);

  for (const player of Object.values(room.players)) {
    player.ready = true;
  }

  io.to(room.code).emit("possessionChange", {
    possessionTeam: room.possessionTeam,
    quarter: room.quarter,
    overtime: room.overtime,
    overtimeNumber: room.overtimeNumber,
    offenseDirection: getDirection(room.possessionTeam, room),
    lineOfScrimmage: room.lineOfScrimmage,
    down: room.down,
    yardsToGo: room.yardsToGo,
    midfieldReached: room.midfieldReached,
    gameMode: room.gameMode
  });

  resetPositions(room);
  updateRoom(room);
}


function scheduleTouchdownNextPossession(room, spot, possessionOptions = {}) {
  clearTimeout(room.touchdownTimer);

  room.touchdownTimer = setTimeout(() => {
    room.touchdownTimer = null;

    // A room may have been removed while the celebration was playing.
    if (rooms[room.code] !== room || room.gameOver) return;

    beginNextPossession(room, spot, possessionOptions);
  }, TOUCHDOWN_POSSESSION_DELAY_MS);
}

function finishDown(room, reason) {
  clearQBTimer(room);

  room.fieldGoalDecisionPending = false;
  room.fieldGoalMode = false;
  room.fieldGoalDecisionMade = false;

  if (room.interceptionReturn) {
    const returningTeam = room.returningTeam;
    const originalOffense = room.interceptionOffense;
    const carrier = getPlayer(room, room.ballCarrier);
    const returnSpot = carrier
      ? carrier.x
      : room.interceptionSpot;

    room.interceptionReturn = false;
    room.returningTeam = null;
    room.interceptionOffense = null;
    room.interceptionReturnStartedAt = 0;
    room.interceptionPauseUntil = 0;
    room.hasCaughtBall = false;
    room.ballInFlight = false;
    room.ballPosition = null;
    room.passTarget = null;
    room.ballCarrier = null;

    // Restore the team whose pass was intercepted so the normal
    // possession rotation can correctly award the ball to the return team.
    room.possessionTeam = originalOffense;

    if (reason === "touchdown") {
      if (returningTeam === "A") {
        room.teamAScore += 7;
      } else {
        room.teamBScore += 7;
      }

      io.to(room.code).emit("touchdown", {
        team: returningTeam,
        points: 7
      });

      // A pick-six is a defensive touchdown. After the score, the team that
      // threw the interception receives the next possession, just like the
      // team that conceded a regular touchdown. Mark the scoring defense's
      // possession as complete and hand the ball back to the original offense.
      room.possessionTeam = originalOffense;

      // Keep the correct receiving team active during the touchdown popup.
      updateRoom(room);
      scheduleTouchdownNextPossession(
        room,
        getOwnTen(originalOffense, room),
        {
          completedPossessionTeam: returningTeam,
          nextPossessionTeam: originalOffense,
          postTouchdown: true
        }
      );
      return;
    }

    beginNextPossession(
      room,
      Number.isFinite(returnSpot) ? returnSpot : room.lineOfScrimmage,
      {
        interceptionReturn: true,
        completedPossessionTeam: originalOffense,
        nextPossessionTeam: returningTeam
      }
    );
    return;
  }

  if (reason === "touchdown") {
    creditPassingTouchdown(room, room.ballCarrier);

    if (room.possessionTeam === "A") {
      room.teamAScore += 7;
    } else {
      room.teamBScore += 7;
    }

    io.to(room.code).emit("touchdown", {
      team: room.possessionTeam,
      points: 7
    });

    updateRoom(room);

    // A normal offensive touchdown always gives the next possession to
    // the team that did NOT score. Pass this explicitly so a quarter or
    // overtime transition cannot fall back to the default opening team.
    const scoringTeam = room.possessionTeam;
    scheduleTouchdownNextPossession(
      room,
      getOwnTen(otherTeam(scoringTeam), room),
      {
        completedPossessionTeam: scoringTeam,
        nextPossessionTeam: otherTeam(scoringTeam),
        postTouchdown: true
      }
    );
    return;
  }

  if (reason === "interception") {
    const spot = Number.isFinite(room.interceptionSpot)
      ? room.interceptionSpot
      : (
          room.passTarget
            ? room.passTarget.x
            : room.lineOfScrimmage
        );

    io.to(room.code).emit("defenseWins", {
      message: "INTERCEPTED! POSSESSION CHANGES!"
    });

    const interceptedOffense = room.possessionTeam;
    beginNextPossession(room, spot, {
      interceptionReturn: true,
      completedPossessionTeam: interceptedOffense,
      nextPossessionTeam: otherTeam(interceptedOffense)
    });
    return;
  }

  const direction = getDirection(room.possessionTeam, room);
  let newSpot = room.lineOfScrimmage;

  if (reason === "tackled" && room.ballCarrier) {
    const carrier = getPlayer(room, room.ballCarrier);

    if (carrier) {
      // Use the actual ball-carrier spot, even when it is behind the line of
      // scrimmage. This allows negative rushing yards and tackles for loss;
      // sacks continue to use their separate fixed-yardage rule below.
      newSpot = carrier.x;

      const reachedEnd = direction === 1
        ? carrier.x >= FIELD_END
        : carrier.x <= FIELD_START;

      if (reachedEnd) {
        creditPassingTouchdown(room, room.ballCarrier);

        if (room.possessionTeam === "A") {
          room.teamAScore += 7;
        } else {
          room.teamBScore += 7;
        }

        io.to(room.code).emit("touchdown", {
          team: room.possessionTeam,
          points: 7
        });

        updateRoom(room);

        // Use the same post-touchdown possession rule when a runner crosses
        // the goal line during the tackle/end-of-play check.
        const scoringTeam = room.possessionTeam;
        scheduleTouchdownNextPossession(
          room,
          getOwnTen(otherTeam(scoringTeam), room),
          {
            completedPossessionTeam: scoringTeam,
            nextPossessionTeam: otherTeam(scoringTeam),
            postTouchdown: true
          }
        );

        return;
      }
    }
  }

  if (reason === "sack") {
    newSpot = room.lineOfScrimmage -
      direction * (5 * PIXELS_PER_YARD);
  }

  newSpot = Math.max(
    FIELD_START,
    Math.min(FIELD_END, newSpot)
  );

  if (
    !room.midfieldReached &&
    hasReachedMidfield(room.possessionTeam, newSpot, room)
  ) {
    room.midfieldReached = true;
    room.down = 1;
  } else {
    room.down++;
  }

  room.lineOfScrimmage = newSpot;

  const target = room.midfieldReached
    ? getTargetEnd(room.possessionTeam, room)
    : MIDFIELD;

  room.yardsToGo = Math.max(
    1,
    Math.ceil(
      Math.abs(target - newSpot) / PIXELS_PER_YARD
    )
  );

  if (room.down > 4) {
    io.to(room.code).emit("defenseWins", {
      message: "TURNOVER ON DOWNS!"
    });

    beginNextPossession(room, newSpot);
    return;
  }

  io.to(room.code).emit("downUpdate", {
    down: room.down,
    yardsToGo: room.yardsToGo,
    lineOfScrimmage: room.lineOfScrimmage,
    midfieldReached: room.midfieldReached,
    offenseDirection: getDirection(room.possessionTeam, room)
  });

  updateRoom(room);

  room.nextPlayTimer = setTimeout(() => {
    if (room.gameOver || room.driveOver) return;

    room.playEnded = false;
    resetPositions(room);
    updateRoom(room);
  }, 1800);
}

function endPlay(room, reason) {
  if (room.playEnded || room.gameOver) return;

  room.playEnded = true;
  room.playStarted = false;

  clearQBTimer(room);
  clearTimeout(room.ballTimer);

  const scorerId = room.ballCarrier || null;
  const carrier = scorerId ? getPlayer(room, scorerId) : null;
  const direction = getDirection(room.possessionTeam, room);

  // The catch-time stat only records the pass depth. Add yards after catch
  // using the receiver's actual end-of-play spot so a long run after a short
  // completion is credited correctly to both passer and receiver.
  const completion = room.lastCompletion;
  if (completion && carrier && carrier.id === completion.receiverId && !room.interceptionReturn) {
    const completionDirection = getDirection(completion.offenseTeam || room.possessionTeam, room);
    const finalReceivingYards = Math.round(
      (carrier.x - Number(completion.lineOfScrimmage)) * completionDirection / PIXELS_PER_YARD
    );
    const addedAfterCatch = finalReceivingYards - (Number(completion.yardsAtCatch) || 0);
    if (addedAfterCatch) {
      getPlayerStats(room, completion.passerId).passingYards += addedAfterCatch;
      getPlayerStats(room, completion.receiverId).receivingYards += addedAfterCatch;
    }
    completion.finalYards = finalReceivingYards;
    // Update the already-recorded completion highlight to show the full gain.
    const highlight = [...(room.gameHighlights || [])].reverse().find(item =>
      item.type === "completion" && item.playerId === completion.receiverId
    );
    if (highlight) {
      highlight.yards = finalReceivingYards;
      highlight.detail = `${completion.passerName || "The quarterback"} connected with ${completion.receiverName || "the receiver"} for ${finalReceivingYards} yards.`;
    }
  }

  const tackledAtEndZone =
    reason === "tackled" &&
    !room.interceptionReturn &&
    carrier &&
    (direction === 1
      ? carrier.x >= FIELD_END
      : carrier.x <= FIELD_START);

  const resultReason = tackledAtEndZone ? "touchdown" : reason;

  // Designed runs are credited from the original line of scrimmage, including
  // negative gains, and rushing touchdowns belong to the actual ball carrier.
  if (carrier && room.ballCarrierType === "run" && !room.interceptionReturn) {
    const rushingYards = Math.round(
      (carrier.x - room.lineOfScrimmage) * direction / PIXELS_PER_YARD
    );
    const rushingStats = getPlayerStats(room, carrier.id);
    rushingStats.rushingAttempts = (Number(rushingStats.rushingAttempts) || 0) + 1;
    rushingStats.rushingYards += rushingYards;
    if (resultReason === "touchdown") rushingStats.rushingTouchdowns++;
  }

  if (resultReason === "touchdown" && scorerId) {
    const scoringTeam = carrier?.team || room.possessionTeam;
    const scorerName = getPlayerStatName(room, scorerId);
    recordGameHighlight(room, {
      type: "touchdown",
      team: scoringTeam,
      playerName: scorerName,
      playerId: scorerId,
      detail: `${scorerName} scored a touchdown for Team ${scoringTeam}!`,
      priority: 100
    });
  } else if (reason === "sack") {
    const sackPlayer = room.lastSackPlayerId ? getPlayer(room, room.lastSackPlayerId) : null;
    recordGameHighlight(room, {
      type: "sack",
      team: sackPlayer?.team || otherTeam(room.possessionTeam),
      playerName: sackPlayer ? getPlayerStatName(room, sackPlayer.id) : "Defense",
      playerId: sackPlayer?.id || null,
      detail: `${sackPlayer ? getPlayerStatName(room, sackPlayer.id) : "The defense"} brought down the quarterback for a sack.`,
      priority: 35
    });
  }

  const spotlightId = scorerId || room.lastCompletion?.receiverId || null;
  const spotlightPlayer = spotlightId ? getPlayer(room, spotlightId) : null;
  const spotlightStats = spotlightId ? getPlayerStats(room, spotlightId) : null;
  io.to(room.code).emit("playEnded", {
    reason: resultReason,
    scorerId: resultReason === "touchdown" ? scorerId : null,
    tacklerId: reason === "tackled" ? (room.lastTacklerId || null) : null,
    playHighlights: Array.isArray(room.currentPlayHighlights)
      ? room.currentPlayHighlights.slice()
      : Array.isArray(room.gameHighlights)
        ? room.gameHighlights.slice(room.playHighlightStartIndex || 0)
        : [],
    spotlight: spotlightPlayer ? {
      id: spotlightId,
      name: getPlayerStatName(room, spotlightId),
      team: spotlightPlayer.team || room.possessionTeam,
      position: String(getEffectiveRole(room, spotlightPlayer) || "PLAYER").toUpperCase(),
      stats: { ...(spotlightStats || EMPTY_PLAYER_STATS) }
    } : null
  });

  // Keep the original reason for the scoring and down logic below.
  room.lastTacklerId = null;
  room.lastSackPlayerId = null;
  finishDown(room, reason);
  updateRoom(room);
}

function sanitizeCareerPlayerRatings(raw, position) {
  if (!raw || typeof raw !== "object") return null;
  const safePosition = String(position || "").toUpperCase();
  const allowed = {
    QB: ["throwPower", "accuracy", "awareness"],
    WR: ["speed", "catching", "routeRunning", "release"],
    CB: ["speed", "coverage", "reaction", "ballSkills"]
  }[safePosition] || [];
  const result = {};
  for (const key of allowed) {
    const value = Number(raw[key]);
    if (Number.isFinite(value)) result[key] = Math.max(40, Math.min(99, value));
  }
  return Object.keys(result).length ? { position: safePosition, ...result, ...sanitizePlayerStyleFields(raw, safePosition) } : null;
}

function sanitizeCareerAdaptation(raw, position) {
  const safePosition = ["QB", "WR", "CB"].includes(String(position || "").toUpperCase())
    ? String(position).toUpperCase()
    : "WR";
  const source = raw && typeof raw === "object" ? raw : {};
  const clampNumber = (value, low, high) => Math.max(low, Math.min(high, Number(value) || 0));
  return {
    position: safePosition,
    level: Math.max(0, Math.min(3, Math.floor(clampNumber(source.level, 0, 3)))),
    sampleGames: Math.max(0, Math.min(30, Math.floor(clampNumber(source.sampleGames, 0, 30)))),
    avgPassingYards: clampNumber(source.avgPassingYards, 0, 600),
    avgPassingTD: clampNumber(source.avgPassingTD, 0, 8),
    avgCatches: clampNumber(source.avgCatches, 0, 20),
    avgReceivingYards: clampNumber(source.avgReceivingYards, 0, 350),
    avgTackles: clampNumber(source.avgTackles, 0, 30),
    avgDefensiveInterceptions: clampNumber(source.avgDefensiveInterceptions, 0, 5)
  };
}

function sanitizeFranchiseAdaptiveProfile(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const allowedOffense = new Set(["run", "quick", "deep", "screen", "playaction"]);
  const allowedDefense = new Set(["cover2", "cover3", "man", "blitz", "runstop"]);
  const offense = String(source.offenseTendency || "");
  const defense = String(source.defenseTendency || "");
  const route = String(source.routeTendency || "").toLowerCase();
  return {
    offenseTendency: allowedOffense.has(offense) ? offense : "",
    offenseRate: Math.max(0, Math.min(1, Number(source.offenseRate) || 0)),
    defenseTendency: allowedDefense.has(defense) ? defense : "",
    defenseRate: Math.max(0, Math.min(1, Number(source.defenseRate) || 0)),
    routeTendency: route.slice(0, 32),
    routeRate: Math.max(0, Math.min(1, Number(source.routeRate) || 0)),
    gamesScouted: Math.max(0, Math.min(12, Math.floor(Number(source.gamesScouted) || 0)))
  };
}

function ensureAdaptiveAIState(room) {
  if (!room.adaptiveAI || typeof room.adaptiveAI !== "object") {
    room.adaptiveAI = { recentTargets: [], recentRoutes: [], recentPassDepth: [], targetCounts: {} };
  }
  if (!Array.isArray(room.adaptiveAI.recentTargets)) room.adaptiveAI.recentTargets = [];
  if (!Array.isArray(room.adaptiveAI.recentRoutes)) room.adaptiveAI.recentRoutes = [];
  if (!Array.isArray(room.adaptiveAI.recentPassDepth)) room.adaptiveAI.recentPassDepth = [];
  if (!room.adaptiveAI.targetCounts || typeof room.adaptiveAI.targetCounts !== "object") room.adaptiveAI.targetCounts = {};
  return room.adaptiveAI;
}

function recordAdaptivePass(room, receiverId, startX, targetX) {
  const adaptive = ensureAdaptiveAIState(room);
  const receiver = receiverId ? getPlayer(room, receiverId) : null;
  if (!receiver) return;
  const route = String(receiver.route?.name || "UNKNOWN ROUTE").toUpperCase();
  adaptive.recentTargets.push({ receiverId: receiver.id, at: Date.now() });
  adaptive.recentTargets = adaptive.recentTargets.slice(-10);
  adaptive.targetCounts[receiver.id] = (Number(adaptive.targetCounts[receiver.id]) || 0) + 1;
  adaptive.recentRoutes.push({ receiverId: receiver.id, route, at: Date.now() });
  adaptive.recentRoutes = adaptive.recentRoutes.slice(-12);
  adaptive.recentPassDepth.push(Math.abs(Number(targetX) - Number(startX)) >= 270 ? "deep" : "short");
  adaptive.recentPassDepth = adaptive.recentPassDepth.slice(-8);
}

function adaptiveReceiverRecentTargets(room, receiverId, limit = 6) {
  const adaptive = ensureAdaptiveAIState(room);
  return adaptive.recentTargets.slice(-limit).filter(item => item.receiverId === receiverId).length;
}

function adaptiveReceiverRecentRouteCount(room, receiverId, routeName, limit = 8) {
  const adaptive = ensureAdaptiveAIState(room);
  const route = String(routeName || "").toUpperCase();
  return adaptive.recentRoutes.slice(-limit).filter(item => item.receiverId === receiverId && item.route === route).length;
}

function chooseAdaptiveAIRoute(room, receiver) {
  const adaptive = ensureAdaptiveAIState(room);
  let pool = AI_ROUTES;
  const profile = room.franchiseAdaptiveProfile || {};
  const defensiveRead = room.careerMode && room.careerAdaptation?.position === "CB" ? Number(room.careerAdaptation.level) || 0 : 0;
  if (profile.defenseTendency === "blitz" && profile.defenseRate >= 0.38) {
    pool = AI_ROUTES.filter(route => Math.max(...route.points.map(point => point[0])) < 300);
  } else if (profile.defenseTendency === "cover2" && profile.defenseRate >= 0.38) {
    pool = AI_ROUTES.filter(route => Math.max(...route.points.map(point => point[0])) >= 300);
  } else if (profile.defenseTendency === "cover3" && profile.defenseRate >= 0.38) {
    pool = AI_ROUTES.filter(route => /QUICK|SLANT|CROSS/i.test(route.name));
  } else if (profile.defenseTendency === "man" && profile.defenseRate >= 0.38) {
    pool = AI_ROUTES.filter(route => /CROSS|COMEBACK|SLANT/i.test(route.name));
  }
  if (defensiveRead >= 2) {
    // When a Player Career corner has been making plays, the opponent mixes
    // route depths and crossing concepts rather than repeatedly testing them.
    const counterPool = AI_ROUTES.filter(route => /CROSS|COMEBACK|QUICK|SLANT/i.test(route.name));
    if (counterPool.length) pool = counterPool;
  }
  if (!pool.length) pool = AI_ROUTES;
  const lastRoutes = adaptive.recentRoutes.slice(-3).map(item => item.route);
  const varied = pool.filter(route => !lastRoutes.includes(String(route.name).toUpperCase()));
  const choices = varied.length ? varied : pool;
  const chosen = choices[Math.floor(Math.random() * choices.length)];
  return chosen || chooseAIRoute(receiver?.route?.name);
}

function getAdaptiveCoverageTarget(room, candidates, assignedReceivers, cornerbackIndex) {
  const adaptive = ensureAdaptiveAIState(room);
  const careerWR = room.careerMode && room.careerAdaptation?.position === "WR"
    ? candidates.find(receiver => receiver.isCareerPlayer)
    : null;
  if (cornerbackIndex === 0 && careerWR && !assignedReceivers.has(careerWR.id) && Number(room.careerAdaptation?.level) >= 1) {
    return careerWR;
  }
  const recentTargetIds = adaptive.recentTargets.slice(-6).map(item => item.receiverId);
  const counts = recentTargetIds.reduce((map, id) => {
    map[id] = (map[id] || 0) + 1;
    return map;
  }, {});
  const favorite = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (favorite && favorite[1] >= 2 && !assignedReceivers.has(favorite[0])) {
    const targeted = candidates.find(receiver => receiver.id === favorite[0]);
    if (targeted) return targeted;
  }
  return null;
}

function getAIQBPassTargets(room, receivers) {
  return (receivers || []).filter(receiver => {
    if (!receiver) return false;
    return !(room?.franchiseFullTeamMode && receiver.position === "RB" && receiver.aiProtectionRole === "pass-protect");
  });
}

function chooseAIQBTargetReceiver(room, qb, receivers) {
  const eligible = getAIQBPassTargets(room, receivers);
  if (!eligible.length) return null;
  if (eligible.length === 1) return eligible[0];

  const defenders = getDefenders(room).filter(Boolean);
  const previousTargetId = room.lastAIQBTargetReceiverId || null;

  const scored = eligible.map(receiver => {
    const nearestDefender = defenders.length
      ? Math.min(...defenders.map(defender => Math.hypot(
          defender.x - receiver.x,
          defender.y - receiver.y
        )))
      : 120;

    const qbDistance = Math.hypot(receiver.x - qb.x, receiver.y - qb.y);
    const routeLength = Math.max(1, receiver.route?.points?.length || 1);
    const routeProgress = Math.min(1, (Number(receiver.routeStep) || 0) / routeLength);

    // More separation is better. Slightly prefer a receiver who has advanced
    // through the route. Randomness avoids perfectly repetitive choices while
    // still letting a clearly open receiver win the decision.
    const qbRatings = getFranchisePlayerRatings(room, qb);
    const awarenessMultiplier = qbRatings
      ? Math.max(0.88, Math.min(1.12, 1 + ((Number(qbRatings.awareness) || 80) - 80) * 0.003))
      : 1;
    const careerTargetBonus = room.careerMode && receiver.isCareerPlayer && room.careerPlayerPosition === "WR" ? 18 : 0;
    const careerCB = room.careerMode && room.careerPlayerPosition === "CB"
      ? defenders.find(defender => defender.isCareerPlayer)
      : null;
    const careerCBDistance = careerCB ? Math.hypot(careerCB.x - receiver.x, careerCB.y - receiver.y) : 999;
    const careerCBLevel = Number(room.careerAdaptation?.level) || 0;
    const careerCBRead = careerCB ? Math.max(0, (125 - careerCBDistance) / 125) * (4 + careerCBLevel * 2.2) : 0;
    const repeatedTargetCount = adaptiveReceiverRecentTargets(room, receiver.id, 5);
    const repeatedTargetPenalty = Math.max(0, repeatedTargetCount - 1) * 2.4;
    const score =
      Math.min(140, nearestDefender) * awarenessMultiplier +
      routeProgress * 12 -
      qbDistance * 0.035 +
      careerTargetBonus - careerCBRead - repeatedTargetPenalty +
      Math.random() * 10;

    return { receiver, score, nearestDefender };
  }).sort((a, b) => b.score - a.score);

  const best = scored[0];
  const nextBest = scored[1];

  // If the previous target is still the best option but the other receiver is
  // close in openness, spread the passing opportunities rather than locking
  // onto one route all game.
  if (
    best.receiver.id === previousTargetId &&
    nextBest &&
    nextBest.score >= best.score - 18
  ) {
    return nextBest.receiver;
  }

  return best.receiver;
}

function applyAIQBAccuracy(room, qb, target) {
  if (!qb) return target;
  const ratings = getFranchisePlayerRatings(room, qb) || {};
  const distance = Math.hypot(target.x - qb.x, target.y - qb.y);
  const accuracy = getPlayerRating(room, qb, "accuracy", 78) +
    (ratings.signatureAbilityId === "pinpoint" ? 2.8 : ratings.signatureAbilityId === "field-vision" ? 1.6 : 0);

  // Short throws stay close to the user's aim. Intermediate throws have a
  // little more variance, while deep balls carry a meaningful miss window.
  let distanceError;
  if (distance < 170) distanceError = 2.5 + distance * 0.012;
  else if (distance < 300) distanceError = 5.5 + (distance - 170) * 0.10;
  else distanceError = 24 + Math.min(58, (distance - 300) * 0.16);

  const accuracyFactor = clampGameplay(1.22 - (accuracy - 70) * 0.009, 0.70, 1.42);
  const automaticFactor = qb.isAutomatic ? 1.08 : 1;
  let pressureFactor = 1;
  if (ratings.position === "QB" || qb.position === "QB" || qb.isAutomatic) {
    const nearestRusher = getDefenders(room).reduce((nearest, defender) =>
      Math.min(nearest, Math.hypot(defender.x - qb.x, defender.y - qb.y)), Infinity);
    const pressure = clampGameplay((68 - nearestRusher) / 48, 0, 1);
    const poiseResistance = ratings.signatureAbilityId === "pocket-poise" ? 0.48 : 1;
    pressureFactor += pressure * 0.18 * poiseResistance;
  }

  const maxError = clampGameplay(distanceError * accuracyFactor * automaticFactor * pressureFactor, 2, 90);
  const errorDistance = Math.sqrt(Math.random()) * maxError;
  const errorAngle = Math.random() * Math.PI * 2;
  return {
    x: Math.max(FIELD_MIN_X, Math.min(FIELD_MAX_X, target.x + Math.cos(errorAngle) * errorDistance)),
    y: Math.max(20, Math.min(480, target.y + Math.sin(errorAngle) * errorDistance))
  };
}

function throwPass(room, target, bullet = false, targetReceiverId = null, explicitPasserId = null) {
  if (
    !room.playStarted ||
    room.playEnded ||
    room.ballInFlight ||
    room.hasCaughtBall
  ) return;

  const qb = explicitPasserId ? getPlayer(room, explicitPasserId) : getQB(room);
  if (!qb) return;
  if (explicitPasserId && getEffectiveRole(room, qb) !== "qb") return;

  const ballStartX = qb.x;
  const ballStartY = qb.y;

  const requestedTarget = {
    x: Math.max(
      FIELD_MIN_X,
      Math.min(FIELD_MAX_X, Number(target.x))
    ),
    y: Math.max(20, Math.min(480, Number(target.y)))
  };

  if (
    !Number.isFinite(requestedTarget.x) ||
    !Number.isFinite(requestedTarget.y)
  ) return;

  const passTarget = applyAIQBAccuracy(room, qb, requestedTarget);

  clearQBTimer(room);

  const basePassSpeed = bullet ? BULLET_SPEED : BALL_SPEED;
  const qbRatings = getFranchisePlayerRatings(room, qb);
  const throwPower = Number(qbRatings?.throwPower) || 80;
  const throwPowerMultiplier = qbRatings
    ? Math.max(0.97, Math.min(1.045, 1 + (throwPower - 80) * 0.0012 + (qbRatings.signatureAbilityId === "cannon-arm" ? 0.012 : 0)))
    : 1;
  const passSpeed = basePassSpeed * throwPowerMultiplier;
  const startedAt = Date.now();

  let ballX = ballStartX;
  let ballY = ballStartY;

  room.ballInFlight = true;
  room.ballPosition = { x: ballX, y: ballY };
  room.passTarget = passTarget;

  let intendedReceiverId = typeof targetReceiverId === "string" ? targetReceiverId : null;
  if (!intendedReceiverId) {
    // Franchise has one human-controlled player and AI receivers. When the
    // human QB throws into a receiver's area, send the nearest AI WR to the
    // actual ball target instead of letting that receiver keep running the route.
    const closestReceiver = getAIQBPassTargets(room, getReceivers(room))
      .map(receiver => ({
        receiver,
        distance: Math.hypot(receiver.x - passTarget.x, receiver.y - passTarget.y)
      }))
      .sort((a, b) => a.distance - b.distance)[0];

    if (closestReceiver?.receiver?.isAI) {
      intendedReceiverId = closestReceiver.receiver.id;
    }
  }
  room.passTargetReceiverId = intendedReceiverId;
  recordAdaptivePass(room, intendedReceiverId, ballStartX, passTarget.x);
  room.interceptionSpot = null;
  room.currentPass = {
    // Capture the passer identity at release. Never infer it later from the
    // player's role, which can change after an interception or possession swap.
    passerId: qb.id,
    passerTeam: qb.team || room.possessionTeam,
    passerName: getPlayerStatName(room, qb.id),
    offenseTeam: room.possessionTeam,
    lineOfScrimmage: room.lineOfScrimmage
  };

  const passDistance = Math.hypot(passTarget.x - ballStartX, passTarget.y - ballStartY);
  const flightTime = Math.max(BALL_UPDATE_RATE, (passDistance / Math.max(1, passSpeed)) * BALL_UPDATE_RATE);
  const arcHeight = bullet
    ? 4 + Math.min(3, passDistance * 0.003)
    : 11 + Math.min(14, passDistance * 0.018);

  io.to(room.code).emit("passThrown", {
    startX: ballX,
    startY: ballY,
    targetX: passTarget.x,
    targetY: passTarget.y,
    flightTime,
    arcHeight,
    bullet
  });

  function updateBall() {
    if (!room.playStarted || room.playEnded) {
      room.ballInFlight = false;
      return;
    }

    const dx = passTarget.x - ballX;
    const dy = passTarget.y - ballY;
    const distance = Math.hypot(dx, dy);

    if (distance <= passSpeed) {
      ballX = passTarget.x;
      ballY = passTarget.y;

      room.ballInFlight = false;
      room.ballPosition = { x: ballX, y: ballY };

      io.to(room.code).emit("ballPosition", {
        x: ballX,
        y: ballY
      });

      const passResult = resolvePassAtTarget(
        room,
        passTarget,
        room.currentPass?.passerId || null
      );
      const interceptor = passResult.interceptor;

      if (interceptor) {
        const originalOffense = room.possessionTeam;
        const returningTeam = interceptor.team;
        const passInfo = room.currentPass;

        getPlayerStats(room, interceptor.id).defensiveInterceptions++;
        recordGameHighlight(room, {
          type: "interception",
          team: interceptor.team,
          playerName: getPlayerStatName(room, interceptor.id),
          detail: `${getPlayerStatName(room, interceptor.id)} came up with a huge interception for Team ${interceptor.team}!`,
          priority: 90
        });
        if (passInfo?.passerId) {
          getPlayerStats(room, passInfo.passerId).qbInterceptions++;
        }
        room.currentPass = null;
        room.lastCompletion = null;

        room.interceptionSpot = interceptor.x;
        room.interceptionReturn = true;
        room.returningTeam = returningTeam;
        room.interceptionOffense = originalOffense;
        room.interceptionReturnStartedAt = Date.now();
        room.interceptionPauseUntil = Date.now() + INTERCEPTION_PAUSE_MS;

        // Switch direction and roles immediately so the interceptor runs
        // toward the opposite end zone and the old offense becomes defense.
        room.possessionTeam = returningTeam;
        room.hasCaughtBall = true;
        room.ballCarrier = interceptor.id;
        room.ballInFlight = false;
        room.ballPosition = null;
        room.passTarget = null;
        room.lineOfScrimmage = interceptor.x;
        room.down = 1;
        room.midfieldReached = hasReachedMidfield(
          returningTeam,
          interceptor.x,
          room
        );

        const returnTarget = room.midfieldReached
          ? getTargetEnd(returningTeam, room)
          : MIDFIELD;

        room.yardsToGo = Math.max(
          1,
          Math.ceil(
            Math.abs(returnTarget - interceptor.x) / PIXELS_PER_YARD
          )
        );

        syncRoles(room);

        io.to(room.code).emit("ballIntercepted", {
          defenderId: interceptor.id,
          returningTeam,
          pauseDuration: INTERCEPTION_PAUSE_MS
        });

        updateRoom(room);
        checkForTackle(room);
        return;
      }

      const caughtBy = passResult.caughtBy;

      if (passResult.deflected && passResult.deflector) {
        const deflector = passResult.deflector;
        recordGameHighlight(room, {
          type: "pass-breakup",
          team: deflector.team || otherTeam(room.possessionTeam),
          playerName: getPlayerStatName(room, deflector.id),
          playerId: deflector.id,
          detail: `${getPlayerStatName(room, deflector.id)} got a hand on the pass and knocked it away.`,
          priority: 24
        });
        room.currentPass = null;
        room.lastCompletion = null;
        io.to(room.code).emit("passBrokenUp", {
          defenderId: deflector.id,
          x: passTarget.x,
          y: passTarget.y,
          deflectionType: passResult.deflectionType || "swat"
        });
        endPlay(room, "incomplete");
        return;
      }

      if (caughtBy) {
        room.hasCaughtBall = true;
        room.ballCarrier = caughtBy.id;

        const passInfo = room.currentPass;
        if (passInfo?.passerId) {
          const yards = Math.round(
            (caughtBy.x - passInfo.lineOfScrimmage) *
            getDirection(passInfo.offenseTeam, room) /
            PIXELS_PER_YARD
          );

          getPlayerStats(room, passInfo.passerId).passingYards += yards;
          const receiverStats = getPlayerStats(room, caughtBy.id);
          receiverStats.catches++;
          receiverStats.receivingYards += yards;

          room.lastCompletion = {
            passerId: passInfo.passerId,
            receiverId: caughtBy.id,
            offenseTeam: passInfo.offenseTeam,
            lineOfScrimmage: passInfo.lineOfScrimmage,
            catchX: caughtBy.x,
            yardsAtCatch: yards,
            passerName: getPlayerStatName(room, passInfo.passerId),
            receiverName: getPlayerStatName(room, caughtBy.id)
          };

          if (yards >= 8) {
            const passerName = getPlayerStatName(room, passInfo.passerId);
            const receiverName = getPlayerStatName(room, caughtBy.id);
            recordGameHighlight(room, {
              type: "completion",
              team: caughtBy.team || passInfo.offenseTeam,
              playerName: receiverName,
              playerId: caughtBy.id,
              playerIds: [caughtBy.id, passInfo?.passerId].filter(Boolean),
              yards,
              detail: `${passerName} connected with ${receiverName} for ${yards} yards.`,
              priority: Math.min(85, 25 + yards)
            });
          }
        }
        room.currentPass = null;

        io.to(room.code).emit("ballCaught", {
          receiverId: caughtBy.id,
          contested: passResult.contested,
          catchStyle: passResult.catchStyle || "secure"
        });

        checkForTackle(room);
      } else {
        endPlay(room, "incomplete");
      }

      return;
    }

    if (Date.now() - startedAt >= MAX_FLIGHT_TIME) {
      room.ballInFlight = false;
      endPlay(room, "incomplete");
      return;
    }

    ballX += (dx / distance) * passSpeed;
    ballY += (dy / distance) * passSpeed;

    room.ballPosition = { x: ballX, y: ballY };

    io.to(room.code).emit("ballPosition", {
      x: ballX,
      y: ballY
    });

    room.ballTimer = setTimeout(
      updateBall,
      BALL_UPDATE_RATE
    );
  }

  updateBall();
}

function moveToward(
  player,
  targetX,
  targetY,
  maxStep,
  minX = FIELD_MIN_X,
  maxX = FIELD_MAX_X
) {
  const dx = targetX - player.x;
  const dy = targetY - player.y;
  const distance = Math.hypot(dx, dy);

  if (distance < 1) {
    player.vx = 0;
    player.vy = 0;
    return false;
  }

  // AI players accelerate and redirect instead of snapping to a new heading
  // every tick. updateAI runs on a 50 ms cadence, so velocity is stored in px/s.
  const tickSeconds = 0.05;
  const desiredStep = Math.min(maxStep, distance);
  const desiredSpeed = desiredStep / tickSeconds;
  const targetVX = (dx / distance) * desiredSpeed;
  const targetVY = (dy / distance) * desiredSpeed;
  const blend = 1 - Math.exp(-tickSeconds / 0.095);
  let velocityX = (Number(player.vx) || 0) + (targetVX - (Number(player.vx) || 0)) * blend;
  let velocityY = (Number(player.vy) || 0) + (targetVY - (Number(player.vy) || 0)) * blend;

  const stepX = velocityX * tickSeconds;
  const stepY = velocityY * tickSeconds;
  const stepDistance = Math.hypot(stepX, stepY);
  const oldX = player.x;
  const oldY = player.y;

  if (stepDistance >= distance) {
    player.x = targetX;
    player.y = targetY;
    velocityX = 0;
    velocityY = 0;
  } else {
    player.x += stepX;
    player.y += stepY;
  }

  player.x = Math.max(minX, Math.min(maxX, player.x));
  player.y = Math.max(20, Math.min(480, player.y));
  player.vx = (player.x - oldX) / tickSeconds;
  player.vy = (player.y - oldY) / tickSeconds;
  player.lastMoveAt = Date.now();

  return Math.hypot(player.x - oldX, player.y - oldY) > 0.05;
}

function chooseAIRunLane(room, runner, direction) {
  const preferredLane = clampGameplay(Number(room.fullTeamRunTargetY) || 250, 55, 445);
  if (!room?.franchiseFullTeamMode || !runner || runner.id === room.franchiseControlledPlayerId) return preferredLane;

  const now = Date.now();
  if (Number(runner.nextAIRunLaneAt) > now && Number.isFinite(Number(runner.aiRunLaneY))) {
    return Number(runner.aiRunLaneY);
  }

  const vision = getPlayerRating(room, runner, "vision", 78);
  const offsets = [-90, -65, -40, -20, 0, 20, 40, 65, 90];
  const defenders = getDefenders(room).filter(defender => {
    if (!defender || defender.team === runner.team) return false;
    if (defender.blockedUntil && now < defender.blockedUntil) return false;
    if (isRusherBlocked(room, defender, now)) return false;
    const ahead = (Number(defender.x) - Number(runner.x)) * direction;
    return ahead > -12 && ahead < 205;
  });

  let bestLane = preferredLane;
  let bestScore = Infinity;
  for (const offset of offsets) {
    const lane = clampGameplay(preferredLane + offset, 48, 452);
    let score = Math.abs(lane - preferredLane) * (0.34 + Math.max(0, vision - 70) * 0.002);
    for (const defender of defenders) {
      const ahead = (Number(defender.x) - Number(runner.x)) * direction;
      const progress = clampGameplay(ahead / 65, 0, 1);
      const expectedY = Number(runner.y) + (lane - Number(runner.y)) * progress;
      const lateralGap = Math.abs(Number(defender.y) - expectedY);
      const gap = Math.hypot(Math.max(0, ahead), lateralGap);
      if (gap < 112) {
        const threatWeight = defender.aiType === "safety" ? 0.78 : defender.aiType === "linebacker" ? 1.10 : 0.96;
        score += (112 - gap) * threatWeight * (1.15 - Math.min(0.35, ahead / 600));
      }
    }
    if (lane < 62 || lane > 438) score += 28;
    if (score < bestScore) { bestScore = score; bestLane = lane; }
  }

  // Give higher-vision backs slightly more frequent lane reads and retain the
  // selected lane briefly to prevent twitching between adjacent gaps.
  runner.aiRunLaneY = bestLane;
  runner.nextAIRunLaneAt = now + clampGameplay(235 - (vision - 70) * 2.2, 130, 260);
  return bestLane;
}

function updateAIReceiverOne(room, now, receiver) {
  if (!receiver) return;

  const direction = getDirection(room.possessionTeam, room);
  const targetEnd = getTargetEnd(room.possessionTeam, room);

  if (
    room.ballInFlight &&
    room.passTarget &&
    !room.hasCaughtBall &&
    room.passTargetReceiverId === receiver.id
  ) {
    if (
      moveToward(
        receiver,
        room.passTarget.x,
        room.passTarget.y,
        AI_WR_PASS_TARGET_SPEED * (receiver.speedMultiplier || 1) * getRatedSpeedMultiplier(room, receiver)
      )
    ) {
      broadcastPlayerMove(room, receiver);
    }

    return;
  }

  if (room.ballCarrier === receiver.id) {
    const carryTarget = targetEnd + direction * 35;
    const carryTargetY = chooseAIRunLane(room, receiver, direction);

    moveToward(
      receiver,
      carryTarget,
      carryTargetY,
      AI_WR_CARRY_SPEED * (receiver.speedMultiplier || 1) * getRatedSpeedMultiplier(room, receiver)
    );

    broadcastPlayerMove(room, receiver);
    checkForTackle(room);
    return;
  }

  if (
    room.hasCaughtBall ||
    receiver.routeFinished ||
    !receiver.route ||
    !receiver.route.points.length
  ) return;

  // Keep following the assigned route through the end zone. Do not replace
  // the route with a straight-line goal-line target or mark the receiver as
  // finished merely because it crossed the goal line. Route waypoints are
  // clamped to the playable end-zone bounds below, then the next route is
  // assigned normally when the current route is complete.

  let step = receiver.routeStep || 0;

  if (step >= receiver.route.points.length) {
    if (receiver.route.custom) {
      receiver.routeFinished = true;
      receiver.vx = 0;
      receiver.vy = 0;
      return;
    }
    if (receiver.routePauseUntil && now < receiver.routePauseUntil) {
      receiver.vx = 0;
      receiver.vy = 0;
      return;
    }
    receiver.routePauseUntil = 0;
    const nextRoute = chooseAIRoute(receiver.route.name);
    setAIRoute(receiver, nextRoute);
    step = 0;
  }

  let waypoint = receiver.route.points[step];

  let targetX = receiver.routeStartX +
    direction * waypoint[0];

  let targetY = receiver.routeStartY +
    waypoint[1];

  targetX = Math.max(
    FIELD_MIN_X + 5,
    Math.min(FIELD_MAX_X - 5, targetX)
  );

  targetY = Math.max(25, Math.min(475, targetY));

  const distance = Math.hypot(
    targetX - receiver.x,
    targetY - receiver.y
  );

  if (distance <= 12) {
    receiver.routeStep++;
    step = receiver.routeStep;

    if (step >= receiver.route.points.length) {
      if (receiver.route.custom) {
        receiver.routeFinished = true;
        receiver.vx = 0;
        receiver.vy = 0;
        broadcastPlayerMove(room, receiver);
        return;
      }
      if (String(receiver.route.name || "").toUpperCase().includes("COMEBACK")) {
        receiver.routePauseUntil = now + 1000;
        receiver.vx = 0;
        receiver.vy = 0;
        broadcastPlayerMove(room, receiver);
        return;
      }
      const nextRoute = chooseAIRoute(receiver.route.name);
      setAIRoute(receiver, nextRoute);
      step = 0;
    }

    waypoint = receiver.route.points[step];

    targetX = receiver.routeStartX +
      direction * waypoint[0];

    targetY = receiver.routeStartY +
      waypoint[1];

    targetX = Math.max(
      FIELD_MIN_X + 5,
      Math.min(FIELD_MAX_X - 5, targetX)
    );

    targetY = Math.max(25, Math.min(475, targetY));
  }

  const oldX = receiver.x;
  const oldY = receiver.y;

  if (
    moveToward(
      receiver,
      targetX,
      targetY,
      AI_WR_SPEED * (receiver.speedMultiplier || 1) * getRatedSpeedMultiplier(room, receiver)
    )
  ) {
    receiver.vx = (receiver.x - oldX) * 20;
    receiver.vy = (receiver.y - oldY) * 20;
    receiver.lastMoveAt = now;

    broadcastPlayerMove(room, receiver);
  }
}

function updateAI(room) {
  // Never let AI players drift during the pre-snap / countdown period.
  if (!room.playStarted || room.playEnded || room.countdownStarted) return;

  const now = Date.now();

  // AI players stay still during the interception announcement.
  if (room.interceptionReturn && now < (room.interceptionPauseUntil || 0)) {
    return;
  }

  // Interception return phase: only move the players who were already
  // involved in the play. The returning team's AI CB may be the carrier;
  // the original offense's AI WR chases it. Do not run normal route/cover
  // logic here because that would spawn or move unrelated AI players.
  if (room.interceptionReturn) {
    const returnCarrier = getPlayer(room, room.ballCarrier);
    const direction = getDirection(room.returningTeam, room);
    const returnEnd = getTargetEnd(room.returningTeam, room);

    if (returnCarrier && returnCarrier.isAI && !(room.franchiseFullTeamMode && returnCarrier.id === room.franchiseControlledPlayerId)) {
      if (
        moveToward(
          returnCarrier,
          returnEnd + direction * 35,
          returnCarrier.y,
          AI_CB_RETURN_SPEED * (returnCarrier.speedMultiplier || 1)
        )
      ) {
        broadcastPlayerMove(room, returnCarrier);
        checkForTackle(room);
      }
    }

    const formerAIReceivers = getAIReceivers(room, room.interceptionOffense);
    for (const formerAIReceiver of formerAIReceivers) {
      if (formerAIReceiver.id === room.ballCarrier || !returnCarrier) continue;
      if (moveToward(formerAIReceiver, returnCarrier.x, returnCarrier.y, AI_WR_RETURN_CHASE_SPEED * (formerAIReceiver.speedMultiplier || 1))) {
        broadcastPlayerMove(room, formerAIReceiver);
        checkForTackle(room);
      }
    }

    return;
  }

  const aiReceivers = getAIReceivers(room);
  const aiCornerbacks = room.franchiseFullTeamMode ? [] : getAICornerbacks(room);
  const direction = getDirection(room.possessionTeam, room);

  for (const receiver of aiReceivers) {
    if (room.franchiseFullTeamMode && receiver.id === room.franchiseControlledPlayerId) continue;
    updateAIReceiverOne(room, now, receiver);
  }

  // AI cornerbacks keep their pre-snap matchups for the entire play.
  // Crossing routes, separation changes, and adaptive scouting never cause
  // a CB to abandon one receiver and pick up another mid-play.
  if (aiCornerbacks.length && now >= (room.aiCBReactUntil || 0)) {
    const carrier = room.hasCaughtBall ? getPlayer(room, room.ballCarrier) : null;
    const receivers = getReceivers(room);
    if (!room.aiCBAssignments || typeof room.aiCBAssignments !== "object") {
      room.aiCBAssignments = Object.create(null);
    }
    const coverageAssignments = room.aiCBAssignments;

    aiCornerbacks.forEach((cornerback, index) => {
      if (room.franchiseFullTeamMode && cornerback.id === room.franchiseControlledPlayerId) return;
      let targetX;
      let targetY;
      let speed;
      const hasSnapAssignment = Object.prototype.hasOwnProperty.call(coverageAssignments, cornerback.id);
      let receiver = receivers.find(candidate => candidate.id === coverageAssignments[cornerback.id]) || null;

      // A corner is never allowed to acquire a new receiver mid-play. If it
      // did not get a pre-snap matchup, it holds its landmark zone instead of
      // guessing and chasing the wrong player.
      if (!hasSnapAssignment) receiver = null;

      const isAssignedPassDefender = Boolean(
        room.ballInFlight &&
        room.passTarget &&
        room.passTargetReceiverId &&
        coverageAssignments[cornerback.id] === room.passTargetReceiverId
      );

      if (isAssignedPassDefender) {
        // Only the CB assigned to the targeted receiver breaks on the ball.
        // Other defenders stay with their own WR instead of all collapsing
        // toward the same landing spot and leaving routes uncovered.
        targetX = room.passTarget.x;
        targetY = Math.max(20, Math.min(480, room.passTarget.y));
        const passIsTargetedAtAIReceiver = aiReceivers.some(
          candidate => candidate.id === room.passTargetReceiverId
        );
        speed = passIsTargetedAtAIReceiver
          ? AI_CB_AI_WR_PASS_SPEED
          : AI_CB_PASS_SPEED;
        if (room.careerMode && room.careerPlayerPosition === "QB") {
          speed *= 1 + Math.min(0.045, (Number(room.careerAdaptation?.level) || 0) * 0.015);
        }
      } else if (carrier) {
        // Once the catch is completed, all nearby defenders can rally to the
        // ball carrier. This is a pursuit/tackle reaction, not a coverage swap.
        targetX = carrier.x;
        targetY = carrier.y;
        speed = AI_CB_CARRY_CHASE_SPEED;
      } else if (receiver) {
        // Stay attached to the receiver assigned at the snap, even when routes
        // cross or another receiver becomes temporarily closer.
        const startingLeverageX = room.lineOfScrimmage + direction * 40;
        const coverageLead = receiver.isAI ? AI_CB_AI_WR_LEAD : 16;
        const receiverLeadX = receiver.x + direction * coverageLead;
        targetX = direction === 1
          ? Math.max(startingLeverageX, receiverLeadX)
          : Math.min(startingLeverageX, receiverLeadX);

        if (receiver.isAI) {
          targetY = receiver.y + (receiver.y < 250 ? 10 : -10);
          speed = AI_CB_AI_WR_COVER_SPEED;
        } else {
          targetY = receiver.y + (receiver.y < 250 ? 18 : -18);
          speed = AI_CB_COVER_SPEED;
        }

        // Opponents can learn a player's habits by improving leverage/speed,
        // but adaptation is deliberately not allowed to change assignments.
        const repeatTargets = adaptiveReceiverRecentTargets(room, receiver.id, 6);
        const routeName = String(receiver.route?.name || "").toUpperCase();
        const repeatRouteCount = adaptiveReceiverRecentRouteCount(room, receiver.id, routeName, 8);
        const careerWRLevel = room.careerMode && receiver.isCareerPlayer && room.careerPlayerPosition === "WR"
          ? Number(room.careerAdaptation?.level) || 0
          : 0;
        const careerQBLevel = room.careerMode && room.careerPlayerPosition === "QB"
          ? Number(room.careerAdaptation?.level) || 0
          : 0;
        const profile = room.franchiseAdaptiveProfile || {};
        const historicRoute = String(profile.routeTendency || "").toUpperCase();
        const routeWasScouted = historicRoute && Number(profile.routeRate) >= 0.3 && routeName.includes(historicRoute);
        const deepStyleWasScouted = profile.offenseTendency === "deep" && Number(profile.offenseRate) >= 0.38 && Math.max(0, ...(receiver.route?.points || [[0, 0]]).map(point => point[0])) >= 300;
        const learnedCoverageBoost = Math.min(0.065,
          Math.max(0, repeatTargets - 1) * 0.012 + Math.max(0, repeatRouteCount - 2) * 0.008 + careerWRLevel * 0.012 + careerQBLevel * 0.009 + (routeWasScouted ? 0.012 : 0) + (deepStyleWasScouted ? 0.01 : 0)
        );
        speed *= 1 + learnedCoverageBoost;
        if (learnedCoverageBoost > 0.025) targetX += direction * Math.min(10, Math.round(learnedCoverageBoost * 120));
      } else {
        // If the original receiver is unavailable, hold the CB in his zone.
        // Do not silently attach him to a different receiver mid-play.
        targetX = room.lineOfScrimmage + direction * 40;
        targetY = index === 0 ? 180 : 320;
        speed = AI_CB_COVER_SPEED;
      }

      speed *= cornerback.speedMultiplier || 1;
      speed *= getCoverageSpeedMultiplier(room, cornerback, room.ballInFlight ? "pass" : "coverage");
      if (moveToward(cornerback, targetX, targetY, speed)) {
        broadcastPlayerMove(room, cornerback);
        checkForTackle(room);
      }
    });
  }

  // If a QB option is called and the user is controlling another player,
  // let the AI quarterback keep the ball and advance instead of standing still.
  if (room.franchiseFullTeamMode && room.hasCaughtBall && room.ballCarrier === room.autoQB?.id &&
      room.franchiseControlledPlayerId !== room.autoQB.id && !room.interceptionReturn) {
    const qbRunner = room.autoQB;
    const targetEnd = getTargetEnd(room.possessionTeam, room);
    if (moveToward(qbRunner, targetEnd + direction * 30, 250,
      5.0 * getRatedSpeedMultiplier(room, qbRunner))) {
      broadcastPlayerMove(room, qbRunner);
      checkForTackle(room);
    }
  }

  // Full Team Franchise: every defender plays a fixed man assignment.
  // Defensive linemen rush; corners, safeties, and linebackers match players.
  if (room.franchiseFullTeamMode) {
    const fullTeamCarrier = room.hasCaughtBall ? getPlayer(room, room.ballCarrier) : null;
    const defenders = getAIDefenders(room, otherTeam(room.possessionTeam));
    const qb = getQB(room);
    const coverageReceivers = getFullTeamCoverageReceivers(room);
    const getManReceiver = id => coverageReceivers.find(player => player.id === id) || null;

    updateFullTeamBlocking(room, now, direction);

    for (const defender of defenders) {
      if (defender.id === room.franchiseControlledPlayerId) continue;
      if (defender.blockedUntil && now < defender.blockedUntil) continue;
      let targetX = defender.x;
      let targetY = defender.y;
      let speed = 2.8;
      const defensiveAssignment = room.aiFullTeamCoverageAssignments?.[defender.id] || null;

      if (defender.aiType === "defensiveLine") {
        if (qb && !room.ballInFlight && !room.hasCaughtBall) {
          targetX = qb.x + direction * 14;
          targetY = qb.y + ((Number(defender.aiSlot) || 1) === 1 ? -19 : 19);
          speed = 4.25 * getRatedSpeedMultiplier(room, defender);
        } else if (fullTeamCarrier) {
          targetX = fullTeamCarrier.x;
          targetY = fullTeamCarrier.y;
          speed = 5.75 * getPlayerRating(room, defender, "tackling", 78) / 80 * getRatedSpeedMultiplier(room, defender);
        } else {
          targetX = room.lineOfScrimmage + direction * 22;
        }
      } else if (fullTeamCarrier && room.ballCarrierType === "run") {
        const runnerDistance = Math.hypot(defender.x - fullTeamCarrier.x, defender.y - fullTeamCarrier.y);
        const runnerProgress = direction === 1
          ? fullTeamCarrier.x - room.lineOfScrimmage
          : room.lineOfScrimmage - fullTeamCarrier.x;
        const ratedTackling = getPlayerRating(room, defender, "tackling", 78) / 80;
        if (defender.aiType === "linebacker") {
          // On inside runs, linebackers read the handoff for a brief moment,
          // hold their second-level landmarks, then fill downhill. This gives
          // the two-man front and attached TE time to create a realistic crease.
          if (now < (room.runDefenseReactUntil || 0)) {
            targetX = room.lineOfScrimmage + direction * 38;
            targetY = defender.y;
            speed = 2.6 * getRatedSpeedMultiplier(room, defender);
          } else {
            targetX = fullTeamCarrier.x;
            targetY = fullTeamCarrier.y;
            speed = 5.15 * ratedTackling * getRatedSpeedMultiplier(room, defender);
          }
        } else if (defender.aiType === "cornerback") {
          // Corners maintain outside leverage for the first step, then become
          // active run-support defenders. They no longer wait for the runner
          // to get within a few pixels while WR blocks hold them at the line.
          const threatensThisSide = Math.abs(defender.y - fullTeamCarrier.y) < 170;
          if ((runnerProgress > 8 && threatensThisSide) || runnerDistance < 132) {
            targetX = fullTeamCarrier.x;
            targetY = fullTeamCarrier.y;
          } else {
            targetX = room.lineOfScrimmage + direction * 30;
            targetY = defender.y + (fullTeamCarrier.y < defender.y ? -12 : 12);
          }
          speed = 5.35 * ratedTackling * getRatedSpeedMultiplier(room, defender);
        } else if (defender.aiType === "safety") {
          // The safety remains the deep last line but closes earlier when the
          // runner breaks through the front seven.
          if (runnerDistance < 180 || runnerProgress > 72) {
            targetX = fullTeamCarrier.x;
            targetY = fullTeamCarrier.y;
          } else {
            targetX = room.lineOfScrimmage + direction * 88;
            targetY = 250;
          }
          speed = 5.35 * ratedTackling * getRatedSpeedMultiplier(room, defender);
        } else {
          targetX = fullTeamCarrier.x;
          targetY = fullTeamCarrier.y;
          speed = 5.05 * ratedTackling * getRatedSpeedMultiplier(room, defender);
        }
      } else if (fullTeamCarrier) {
        targetX = fullTeamCarrier.x;
        targetY = fullTeamCarrier.y;
        speed = (defender.aiType === "cornerback" ? 5.88 : 5.62) *
          getPlayerRating(room, defender, "tackling", 78) / 80 * getRatedSpeedMultiplier(room, defender);
      } else {
        const assignment = defensiveAssignment;
        if (assignment?.type === "blitz") {
          if (qb && !room.ballInFlight && !room.hasCaughtBall) {
            targetX = qb.x + direction * 12;
            targetY = qb.y + (defender.y < qb.y ? -5 : 5);
          }
          speed = 5.8 * getRatedSpeedMultiplier(room, defender);
        } else if (assignment?.type === "spy") {
          // The safety stays between the QB and deep middle, then closes on
          // the ball without being assigned to double a receiver.
          if (room.ballInFlight && room.passTarget && Math.abs(room.passTarget.x - room.lineOfScrimmage) > 125) {
            targetX = room.lineOfScrimmage + direction * 105;
            targetY = 250;
          } else if (qb) {
            targetX = room.lineOfScrimmage + direction * 105;
            targetY = 250 + (qb.y - 250) * 0.12;
          }
          speed = 4.85 * getCoverageSpeedMultiplier(room, defender, "coverage") * getRatedSpeedMultiplier(room, defender);
        } else if (assignment?.type === "man") {
          const receiver = getManReceiver(assignment.targetId);
          if (receiver) {
            if (room.ballInFlight && room.passTarget && room.passTargetReceiverId === receiver.id) {
              targetX = room.passTarget.x;
              targetY = room.passTarget.y;
            } else {
              const leverage = defender.aiType === "cornerback" ? 13 : receiver.position === "TE" ? 10 : 7;
              targetX = receiver.x + direction * leverage;
              targetY = receiver.y + (receiver.y < 250 ? 7 : -7);
            }
          }
          const isTightEndMatchup = receiver.position === "TE" || assignment?.matchupRole === "tightEnd";
          if (isTightEndMatchup) {
            // TEs are commonly covered by LBs or safeties, but a slot-based
            // LB speed penalty made every vertical TE route a free win. Give
            // the selected TE defender a modest matchup-specific pursuit base
            // and grade it with coverage/reaction rather than CB ball skills.
            speed = (defender.aiType === "cornerback" ? 6.05 : defender.aiType === "safety" ? 5.96 : 5.86) *
              getCoverageSpeedMultiplier(room, defender, "coverage") *
              getRatedSpeedMultiplier(room, defender);
          } else {
            speed = (defender.aiType === "cornerback" ? (room.ballInFlight ? 6.20 : 6.05) : defender.aiType === "safety" ? 5.76 : 5.56) *
              getCoverageSpeedMultiplier(room, defender, room.ballInFlight ? "pass" : "coverage") *
              getRatedSpeedMultiplier(room, defender);
          }
        } else {
          const depth = Number(assignment?.depth) || (defender.aiType === "safety" ? 120 : 44);
          const lane = Number(assignment?.lane) || 250;
          const zoneX = room.lineOfScrimmage + direction * depth;
          const zoneY = lane;
          const widthX = Number(assignment?.widthX) || 80;
          const widthY = Number(assignment?.widthY) || 75;
          // A zone defender never picks a new receiver merely because that
          // receiver became the nearest player. That old behavior let
          // overlapping zones pile onto one route and abandon another.
          // Each defender tracks only its unique snap-time primary threat
          // while that threat is inside the defender's responsibility area.
          const primaryZoneReceiver = assignment?.targetId
            ? getManReceiver(assignment.targetId)
            : null;
          const primaryDx = primaryZoneReceiver ? Math.abs(primaryZoneReceiver.x - zoneX) : Infinity;
          const primaryDy = primaryZoneReceiver ? Math.abs(primaryZoneReceiver.y - zoneY) : Infinity;
          const primaryReceiverInsideZone = Boolean(
            primaryZoneReceiver &&
            primaryDx <= widthX + 34 &&
            primaryDy <= widthY + 22
          );
          const passTargetInsideZone = Boolean(
            room.ballInFlight && room.passTarget &&
            Math.abs(room.passTarget.x - zoneX) <= widthX + 24 &&
            Math.abs(room.passTarget.y - zoneY) <= widthY + 24
          );
          const passIsForPrimaryReceiver = Boolean(
            passTargetInsideZone && assignment?.targetId &&
            room.passTargetReceiverId === assignment.targetId
          );
          const safetyCanBreakOnZonePass = Boolean(
            passTargetInsideZone && !assignment?.targetId && defender.aiType === "safety"
          );
          if (passIsForPrimaryReceiver || safetyCanBreakOnZonePass) {
            targetX = room.passTarget.x;
            targetY = room.passTarget.y;
          } else if (primaryReceiverInsideZone) {
            targetX = primaryZoneReceiver.x + direction * 5;
            targetY = primaryZoneReceiver.y + (primaryZoneReceiver.y < 250 ? 5 : -5);
          } else {
            // Hold the landmark until the assigned threat enters this zone.
            // Do not substitute a different receiver mid-play.
            targetX = zoneX;
            targetY = zoneY;
          }
          speed = (defender.aiType === "cornerback" ? 5.90 : defender.aiType === "safety" ? 5.65 : 5.50) *
            getCoverageSpeedMultiplier(room, defender, room.ballInFlight ? "pass" : "coverage") *
            getRatedSpeedMultiplier(room, defender);
        }
      }

      if (moveToward(defender, targetX, targetY, speed)) {
        broadcastPlayerMove(room, defender);
        if (room.hasCaughtBall) checkForTackle(room);
      }
      if (defender.aiType === "defensiveLine" ||
          (defensiveAssignment?.type === "blitz" && !room.ballInFlight && !room.hasCaughtBall)) {
        if (checkForQuarterbackSack(room, defender)) return;
      }
    }
  }

  // No automatic route-finished pass when a human receiver is present.
  // Press 1 for the human receiver or 2 for the AI receiver.
  // Preserve AI-to-AI passing if there are no human receivers.
  const availableReceivers = getAIQBPassTargets(room, room.careerMode ? getReceivers(room) : aiReceivers);
  if (
    !hasHumanQB(room) &&
    !(room.franchiseFullTeamMode && getQB(room)?.id === room.franchiseControlledPlayerId) &&
    availableReceivers.length > 0 &&
    (room.careerMode || !getReceivers(room).some(p => !p.isAI)) &&
    !room.ballInFlight &&
    !room.hasCaughtBall &&
    now >= room.aiPassAt
  ) {
    room.aiPassAt = now + (room.careerMode ? 4200 : 5000);

    const qb = getQB(room);
    const targetReceiver = qb
      ? chooseAIQBTargetReceiver(room, qb, availableReceivers)
      : null;

    if (qb && targetReceiver) {
      room.lastAIQBTargetReceiverId = targetReceiver.id;
      const target = calculateLeadTarget(
        targetReceiver,
        qb.x,
        qb.y,
        false
      );

      throwPass(room, target, false, targetReceiver.id);
    }
  }
}

function createGeneratedPositionRatings(team, position, slot) {
  const positionKey = String(position || "WR").toUpperCase();
  const sets = {
    WR: ["speed", "catching", "routeRunning", "release", "awareness"],
    RB: ["speed", "carrying", "breakTackle", "vision", "catching", "blocking", "passProtection", "strength", "awareness"],
    TE: ["speed", "catching", "routeRunning", "blocking", "strength", "awareness"],
    OL: ["runBlocking", "passBlocking", "strength", "awareness"],
    CB: ["speed", "coverage", "reaction", "ballSkills", "tackling"],
    S: ["speed", "coverage", "reaction", "ballSkills", "tackling"],
    LB: ["speed", "coverage", "reaction", "tackling", "passRush", "strength"],
    DL: ["speed", "strength", "passRush", "tackling", "awareness"],
    K: ["kickAccuracy", "kickPower", "awareness"]
  };
  const keys = sets[positionKey] || ["speed", "awareness"];
  const seed = `${team}:${positionKey}:${slot}`;
  const result = { position: positionKey };
  for (const key of keys) {
    let hash = 2166136261;
    const source = `${seed}:${key}`;
    for (let i = 0; i < source.length; i++) {
      hash ^= source.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    // Generated supporting starters are competitive but not elite by default.
    result[key] = 72 + (Math.abs(hash) % 19);
  }
  result.overall = getRatingAverage(result, keys, 80);
  return result;
}

const FULL_TEAM_FIRST_NAMES = [
  "Marcus", "Devin", "Jordan", "Troy", "Cameron", "Jalen", "Ethan", "Malik",
  "Darius", "Logan", "Andre", "Tyler", "Noah", "Xavier", "Isaiah", "Caleb",
  "Miles", "Grant", "Brandon", "Micah", "Rashad", "Aaron", "Dylan", "Kendrick",
  "Cole", "Jayden", "Trevor", "Nolan", "Damien", "Quentin", "Eli", "Zay"
];
const FULL_TEAM_LAST_NAMES = [
  "Bennett", "Carter", "Mitchell", "Brooks", "Hayes", "Parker", "Reed", "Foster",
  "Turner", "Collins", "Morgan", "Peterson", "Price", "Cooper", "Morris", "Dawson",
  "Jenkins", "Sanders", "Powell", "Ward", "Griffin", "Ross", "Hughes", "Bailey",
  "Murphy", "Cook", "Bell", "Howard", "Bryant", "James", "Evans", "Coleman"
];
function generatedFullTeamPlayerName(team, position, slot) {
  const nameKey = `${String(position || "P").toUpperCase()}_${Number(slot) || 1}`;
  const stableSlot = {
    RB_1: 0, TE_1: 1, OL_1: 2, OL_2: 3, DL_1: 4, DL_2: 5,
    LB_1: 6, LB_2: 7, S_1: 8, QB_1: 9, WR_1: 10, WR_2: 11, CB_1: 12, CB_2: 13
  }[nameKey] ?? 14;
  const teamOffset = String(team || "A").toUpperCase() === "B" ? 16 : 0;
  const firstIndex = (stableSlot * 3 + teamOffset) % FULL_TEAM_FIRST_NAMES.length;
  const lastIndex = (stableSlot * 7 + teamOffset) % FULL_TEAM_LAST_NAMES.length;
  return `${FULL_TEAM_FIRST_NAMES[firstIndex]} ${FULL_TEAM_LAST_NAMES[lastIndex]}`;
}

function createAIPlayers(room) {
  room.aiPlayers = {};

  const makePlayer = (team, position, slot, name, aiType, x, y) => {
    const idPrefix = position === "OL" ? "AI_OL" :
      ["DL", "LB", "S"].includes(position) ? `AI_${position}` :
      position === "CB" ? "AI_CB" : "AI_WR";
    const id = `${idPrefix}_${team}_${slot}`;
    const safeName = cleanFranchiseRosterPlayerName(name) || `${position} ${slot}`;
    const jerseyByPosition = {
      WR: [10, 11],
      RB: [28, 29, 30, 31],
      TE: [87, 88, 89, 90, 91],
      OL: [60, 61],
      CB: [21, 24],
      S: [31],
      LB: [50, 51],
      DL: [90, 91]
    };
    const jerseyNumber = jerseyByPosition[position]?.[Math.max(0, Number(slot) - 1)] ?? (Number(slot) || 0);
    room.aiPlayers[id] = {
      id,
      name: safeName,
      team,
      aiType,
      aiSlot: slot,
      jerseyNumber,
      position,
      role: aiType === "offensiveLine" ? "blocker" : ["cornerback", "safety", "linebacker", "defensiveLine"].includes(aiType) ? "cb" : "wr",
      x,
      y,
      vx: 0,
      vy: 0,
      joinOrder: 900 + slot + ({ WR: 0, RB: 10, TE: 20, OL: 30, CB: 40, S: 50, LB: 60, DL: 70 }[position] || 0),
      ready: true,
      isAI: true,
      franchiseRatings: room.franchisePlayerRatings?.[safeName] || createGeneratedPositionRatings(team, position, slot),
      speedMultiplier: Math.max(0.88, Math.min(1.04, Number(room.franchisePlayerEffects?.[safeName]?.speedMultiplier) || 1)),
      lastMoveAt: Date.now(),
      route: null,
      routeStep: 0,
      routeStartX: 0,
      routeStartY: 0,
      routeFinished: false,
      appearance: {
        hairColor: "black",
        hairLength: "short",
        shirt: team === "A" ? "football-a" : "football-b",
        pants: "white-football-pants"
      }
    };
  };

  for (const team of ["A", "B"]) {
    let receiverNames = room.franchiseMode
      ? [...(room.franchiseRosterNames?.[team]?.wr || [])]
      : room.careerMode
        ? (room[`aiReceiver${team}Enabled`] ? Array.from({ length: room.careerPlayerPosition === "WR" && team === "A" ? 1 : 2 }, (_, index) => `Career Receiver ${index + 1}`) : [])
        : (room[`aiReceiver${team}Enabled`] ? ["AI Receiver"] : []);
    let cornerbackNames = room.franchiseMode
      ? [...(room.franchiseRosterNames?.[team]?.cb || [])]
      : room.careerMode
        ? (room[`aiCornerback${team}Enabled`] ? Array.from({ length: room.careerPlayerPosition === "CB" && team === "A" ? 1 : 2 }, (_, index) => `Career Cornerback ${index + 1}`) : [])
        : (room[`aiCornerback${team}Enabled`] ? ["AI Cornerback"] : []);

    if (room.franchiseMode && !room.franchiseFullTeamMode && team === "A") {
      if (room.franchiseOffensePlayerRole === "wr" && room.franchiseOffensePlayerName) {
        receiverNames = receiverNames.filter(name => name !== room.franchiseOffensePlayerName);
      }
      if (room.franchiseDefensePlayerName) {
        cornerbackNames = cornerbackNames.filter(name => name !== room.franchiseDefensePlayerName);
      }
    }

    if (room.franchiseFullTeamMode) {
      // GRIDIRON Full Team is 7v7. Offense: QB (server-managed), RB, 2 WR,
      // TE, and 2 OL. Defense: 2 DL, 2 LB, 2 CB, and 1 S.
      const wrNames = [
        receiverNames[0] || generatedFullTeamPlayerName(team, "WR", 1),
        receiverNames[1] || generatedFullTeamPlayerName(team, "WR", 2)
      ];
      wrNames.forEach((name, index) => makePlayer(
        team, "WR", index + 1, name, "receiver",
        Math.max(FIELD_MIN_X, room.lineOfScrimmage - 46), index === 0 ? 68 : 432
      ));
      makePlayer(team, "RB", 4, room.franchiseRosterNames?.[team]?.rb || generatedFullTeamPlayerName(team, "RB", 1), "runningBack", room.lineOfScrimmage - 128, 250);
      makePlayer(team, "TE", 5, room.franchiseRosterNames?.[team]?.te || generatedFullTeamPlayerName(team, "TE", 1), "tightEnd", room.lineOfScrimmage - 9, 352);
      for (let i = 1; i <= 2; i++) {
        const name = room.franchiseRosterNames?.[team]?.ol?.[i - 1] || generatedFullTeamPlayerName(team, "OL", i);
        makePlayer(team, "OL", i, name, "offensiveLine", room.lineOfScrimmage - 15, i === 1 ? 210 : 290);
      }

      const cbNames = [
        cornerbackNames[0] || generatedFullTeamPlayerName(team, "CB", 1),
        cornerbackNames[1] || generatedFullTeamPlayerName(team, "CB", 2)
      ];
      cbNames.forEach((name, index) => makePlayer(
        team, "CB", index + 1, name, "cornerback",
        room.lineOfScrimmage + 44, index === 0 ? 92 : 408
      ));
      for (let i = 1; i <= 2; i++) {
        const dlName = room.franchiseRosterNames?.[team]?.dl?.[i - 1] || generatedFullTeamPlayerName(team, "DL", i);
        const lbName = room.franchiseRosterNames?.[team]?.lb?.[i - 1] || generatedFullTeamPlayerName(team, "LB", i);
        makePlayer(team, "DL", i, dlName, "defensiveLine", room.lineOfScrimmage + 30, i === 1 ? 210 : 290);
        makePlayer(team, "LB", i, lbName, "linebacker", room.lineOfScrimmage + 64, i === 1 ? 145 : 355);
      }
      makePlayer(team, "S", 1, room.franchiseRosterNames?.[team]?.s || generatedFullTeamPlayerName(team, "S", 1), "safety", room.lineOfScrimmage + 136, 250);
      continue;
    }

    receiverNames.forEach((name, index) => {
      const slot = index + 1;
      makePlayer(team, "WR", slot, name || `Receiver ${slot}`, "receiver",
        Math.max(FIELD_MIN_X, room.lineOfScrimmage - 35), slot === 1 ? 155 : 345);
    });

    cornerbackNames.forEach((name, index) => {
      const slot = index + 1;
      makePlayer(team, "CB", slot, name || `Cornerback ${slot}`, "cornerback",
        Math.max(FIELD_START, Math.min(FIELD_END, room.lineOfScrimmage + getDirection(room.possessionTeam, room) * 40)),
        slot === 1 ? 155 : 345);
    });
  }
}

function getIntroductionOverall(room, player) {
  const ratings = room.franchisePlayerRatings?.[player.name] ||
    room.franchisePlayerRatings?.[cleanChatName(player.name)] ||
    player.franchiseRatings || {};
  const keysByPosition = {
    QB: ["throwPower", "accuracy", "awareness"],
    WR: ["speed", "catching", "routeRunning", "release"],
    RB: ["speed", "carrying", "breakTackle", "vision", "catching", "blocking", "passProtection", "strength", "awareness"],
    TE: ["speed", "catching", "routeRunning", "blocking", "passProtection", "strength", "awareness"],
    OL: ["runBlocking", "passBlocking", "strength", "awareness"],
    CB: ["speed", "coverage", "reaction", "ballSkills"],
    S: ["speed", "coverage", "reaction", "ballSkills", "tackling"],
    LB: ["speed", "coverage", "reaction", "tackling", "passRush"],
    DL: ["speed", "strength", "passRush", "tackling"]
  };
  const keys = keysByPosition[player.position] || [];
  if (Number.isFinite(Number(ratings.overall))) return Math.round(Number(ratings.overall));
  return getRatingAverage(ratings, keys, 80);
}

function buildIntroductionRoster(room) {
  const roster = [];
  if (room.franchiseMode) {
    for (const player of Object.values(room.players || {})) {
      roster.push({
        id: player.id,
        name: getPlayerStatName(room, player.id),
        team: player.team || "A",
        position: String(room.careerMode && player.isCareerPlayer ? room.careerPlayerPosition : (player.offensiveRole || "player")).toUpperCase(),
        jerseyNumber: player.jerseyNumber,
        appearance: player.appearance || defaultAppearance(),
        franchiseRatings: getFranchisePlayerRatings(room, player) || null
      });
    }

    // Include both teams' full player groups so each side can introduce its
    // own two stars, even when one team starts on offense and the other on D.
    for (const player of Object.values(room.aiPlayers || {})) {
      roster.push({
        id: player.id,
        name: getPlayerStatName(room, player.id),
        team: player.team || "A",
        position: String(player.position || "PLAYER").toUpperCase(),
        jerseyNumber: player.jerseyNumber,
        appearance: player.appearance || defaultAppearance(),
        franchiseRatings: getFranchisePlayerRatings(room, player) || player.franchiseRatings || null
      });
    }

    for (const team of ["A", "B"]) {
      const hasTeamQB = roster.some(player => player.team === team && player.position === "QB");
      if (!hasTeamQB) {
        const qbName = room.franchiseRosterNames?.[team]?.qb || generatedFullTeamPlayerName(team, "QB", 1);
        roster.push({
          id: `AUTO_QB_${team}`,
          name: qbName,
          team,
          position: "QB",
          jerseyNumber: 1,
          appearance: defaultAppearance(),
          franchiseRatings: room.franchisePlayerRatings?.[qbName] || createGeneratedPositionRatings(team, "QB", 1)
        });
      }
    }

    for (const player of roster) player.overall = getIntroductionOverall(room, player);
    const stars = [];
    for (const team of ["A", "B"]) {
      const teamPlayers = roster.filter(player => player.team === team);
      const offensiveStar = teamPlayers
        .filter(player => ["QB", "RB", "WR", "TE"].includes(player.position))
        .sort((a, b) => b.overall - a.overall || String(a.name).localeCompare(String(b.name)))[0];
      const defensiveStar = teamPlayers
        .filter(player => ["CB", "S", "LB", "DL"].includes(player.position))
        .sort((a, b) => b.overall - a.overall || String(a.name).localeCompare(String(b.name)))[0];
      if (offensiveStar) {
        offensiveStar.starLabel = "OFFENSIVE STAR";
        stars.push(offensiveStar);
      }
      if (defensiveStar && defensiveStar.id !== offensiveStar?.id) {
        defensiveStar.starLabel = "DEFENSIVE STAR";
        stars.push(defensiveStar);
      }
    }
    return stars.sort((a, b) => (a.team === "A" ? 0 : 1) - (b.team === "A" ? 0 : 1) || (a.starLabel === "OFFENSIVE STAR" ? -1 : 1));
  }

  for (const player of Object.values(room.players || {})) {
    roster.push({
      id: player.id,
      name: getPlayerStatName(room, player.id),
      team: player.team || "A",
      position: String(room.careerMode && player.isCareerPlayer ? room.careerPlayerPosition : (player.offensiveRole || "player")).toUpperCase(),
      jerseyNumber: player.jerseyNumber,
      appearance: player.appearance || defaultAppearance()
    });
  }
  if (!hasHumanQB(room)) {
    roster.push({
      id: "AUTO_QB",
      name: "AI Quarterback",
      team: room.possessionTeam,
      position: "QB",
      appearance: defaultAppearance()
    });
  }
  return roster;
}

function finishPregameIntroductions(room) {
  if (!room || !room.introActive) return;
  clearTimeout(room.introTimer);
  room.introTimer = null;
  room.introActive = false;
  room.introCompleted = true;
  io.to(room.code).emit("pregameIntroductionsEnd", { skipped: false });
  updateRoom(room);
  startCountdown(room);
}

function startPregameIntroductions(room) {
  if (room.introActive || room.introCompleted) return false;
  room.introActive = true;
  room.hasStartedGame = true;
  const roster = buildIntroductionRoster(room);
  // The sequential tunnel intro presents only the selected Franchise stars.
  const duration = Math.max(7200, Math.min(32000, roster.length * 1250 + 1200));
  io.to(room.code).emit("pregameIntroductionsStart", {
    roster,
    duration,
    presentation: room.franchisePresentation || null
  });
  updateRoom(room);
  room.introTimer = setTimeout(() => {
    finishPregameIntroductions(room);
  }, duration);
  return true;
}

function startNewRoomGame(room) {
  clearTimeout(room.introTimer);
  room.franchiseControlledPlayerId = null;
  room.gameId = randomUUID();
  room.careerResultsSaved = false;
  room.careerSavePromise = null;
  room.introTimer = null;
  room.introActive = false;
  room.introCompleted = false;
  room.quarter = 1;
  room.overtime = false;
  room.overtimeNumber = 0;
  room.coinTossPending = Boolean(room.franchiseMode);
  room.coinTossPresented = false;
  room.coinTossWinner = room.franchiseMode ? (Math.random() < 0.5 ? "A" : "B") : null;
  room.secondHalfReceivingTeam = null;
  room.halftimePending = false;
  room.halftimeComplete = false;
  room.halftimeResumeSpot = null;
  room.possessionTeam = room.franchiseMode
    ? "A"
    : room.careerMode
      ? (room.careerFirstPossession || (Math.random() < 0.5 ? "A" : "B"))
      : "A";
  room.possessionsCompleted = { A: false, B: false };
  room.teamAScore = 0;
  room.teamBScore = 0;
  room.gameOver = false;
  room.gameWinner = null;
  room.gameHighlights = [];
  room.lastAIQBTargetReceiverId = null;
  room.currentPlayType = null;
  room.currentPlayCall = null;
  room.runDefenseReactUntil = 0;
  room.pendingAIRoutes = {};
  room.pendingAIRoute = null;

  resetDriveAt(room, getOwnEnd(room.possessionTeam, room));
  syncRoles(room);
  resetPositions(room);
  if (room.franchiseFullTeamMode) assignFullTeamCoverage(room);
}

io.on("connection", socket => {
  socket.on("authenticateAccount", async (token, callback) => {
    try {
      const userId = await verifyNeonAuthToken(token);
      socket.data.accountUserId = userId;

      const room = getRoom(socket.data.roomCode);
      if (room && room.players[socket.id]) {
        room.players[socket.id].accountUserId = userId;
      }

      if (typeof callback === "function") callback({ success: true });
    } catch (error) {
      if (typeof callback === "function") {
        callback({ success: false, message: "Could not verify your account. Please sign in again." });
      }
    }
  });

  socket.on("clearAccountAuth", () => {
    socket.data.accountUserId = null;
    const room = getRoom(socket.data.roomCode);
    if (room && room.players[socket.id]) {
      room.players[socket.id].accountUserId = null;
    }
  });

  socket.on("requestRoomState", () => {
    const room = getRoom(socket.data.roomCode);

    if (room) {
      const viewer = room.players[socket.id] || null;

      socket.emit(
        "roomUpdate",
        roomInfo(room, viewer)
      );
    }
  });

  socket.on("pingCheck", clientTime => {
    socket.emit("pingResult", clientTime);
  });

  socket.on("createRoom", (settings, callback) => {
    if (typeof settings === "function") {
      callback = settings;
      settings = {};
    }

    settings = settings || {};

    let code = makeRoomCode();

    while (rooms[code]) {
      code = makeRoomCode();
    }

    const selectedMode = settings.gameMode === "classic"
      ? "classic"
      : "full";
    const careerPlayerPosition = ["QB", "WR", "CB"].includes(String(settings.careerPlayerPosition || "").toUpperCase())
      ? String(settings.careerPlayerPosition).toUpperCase()
      : null;
    const careerPlayerName = cleanChatName(settings.careerPlayerName || settings.chatName || "Career Player");
    const careerMode = settings.playerCareerMode === true && Boolean(careerPlayerPosition) && !Boolean(settings.franchiseMode === true);

    const franchiseRosterNames = settings.franchiseMode === true
      ? sanitizeFranchiseRosterNames(settings.franchiseRosterNames)
      : null;
    const franchiseCustomPlaybook = settings.franchiseMode === true && settings.franchiseControlMode === "full-team"
      ? sanitizeFranchiseCustomPlaybook(settings.franchiseCustomPlaybook)
      : [];
    const franchisePlayerRatings = franchiseRosterNames
      ? sanitizeFranchisePlayerRatings(settings.franchisePlayerRatings, franchiseRosterNames)
      : {};
    const franchisePlayerEffects = {};
    if (franchiseRosterNames && settings.franchisePlayerEffects && typeof settings.franchisePlayerEffects === "object") {
      const validRosterNames = [
        ...[franchiseRosterNames.A, franchiseRosterNames.B].flatMap(roster => [
          roster?.qb, roster?.rb, ...(roster?.wr || []), roster?.te, ...(roster?.ol || []),
          ...(roster?.dl || []), ...(roster?.lb || []), ...(roster?.cb || []), roster?.s
        ])
      ].filter(Boolean);
      for (const [rawName, rawEffect] of Object.entries(settings.franchisePlayerEffects).slice(0, 32)) {
        const name = cleanFranchiseRosterPlayerName(rawName);
        const multiplier = Number(rawEffect?.speedMultiplier);
        if (validRosterNames.includes(name) && Number.isFinite(multiplier)) {
          franchisePlayerEffects[name] = { speedMultiplier: Math.max(0.88, Math.min(1.04, multiplier)) };
        }
      }
    }

    const requestedOffenseRole = String(settings.franchiseOffensePlayerRole || "none").toLowerCase();
    const requestedOffenseName = cleanFranchiseRosterPlayerName(settings.franchiseOffensePlayerName);
    const requestedDefenseName = cleanFranchiseRosterPlayerName(settings.franchiseDefensePlayerName);

    const offenseChoiceValid = requestedOffenseRole === "none" ||
      (requestedOffenseRole === "qb" && requestedOffenseName === franchiseRosterNames?.A?.qb) ||
      (requestedOffenseRole === "wr" && (franchiseRosterNames?.A?.wr || []).includes(requestedOffenseName));
    const defenseChoiceValid = !requestedDefenseName ||
      (franchiseRosterNames?.A?.cb || []).includes(requestedDefenseName);

    const franchiseMode = Boolean(
      settings.franchiseMode === true &&
      franchiseRosterNames &&
      offenseChoiceValid &&
      defenseChoiceValid
    );
    const selectedFranchiseOffenseRole = franchiseMode && requestedOffenseRole !== "none"
      ? requestedOffenseRole
      : null;
    const selectedFranchiseOffenseName = selectedFranchiseOffenseRole ? requestedOffenseName : null;
    const selectedFranchiseDefenseName = franchiseMode && requestedDefenseName
      ? requestedDefenseName
      : null;
    const franchiseChatName = selectedFranchiseOffenseName || selectedFranchiseDefenseName || "Franchise Coach";

    const room = {
      code,
      players: {},
      aiPlayers: {},
      pendingAppearances: {},
      playerStats: {},
      gameHighlights: [],
      currentPass: null,
      lastCompletion: null,
      pendingAIRoute: null,
      pendingAIRoutes: {},
      lastAIQBTargetReceiverId: null,

      gameMode: franchiseMode || careerMode ? "full" : selectedMode,
      franchiseMode,
      franchiseFullTeamMode: Boolean(franchiseMode && settings.franchiseControlMode === "full-team"),
      franchiseCoverageScheme: sanitizeFranchiseDefensivePlan(settings.franchiseDefensivePlan).coverage,
      franchiseDefensiveMatchups: sanitizeFranchiseDefensiveMatchups(settings.franchiseDefensiveMatchups),
      franchiseDefensivePlan: sanitizeFranchiseDefensivePlan(settings.franchiseDefensivePlan),
      aiFullTeamDefensivePlan: { front: "base", coverage: "man", pressure: "balanced", safetyHelp: "none" },
      franchiseGamePlan: settings.franchiseGamePlan && typeof settings.franchiseGamePlan === "object" ? {
        offenseFocus: String(settings.franchiseGamePlan.offenseFocus || "balanced").slice(0, 32),
        defenseFocus: String(settings.franchiseGamePlan.defenseFocus || "balanced").slice(0, 32),
        halftimeOffenseFocus: String(settings.franchiseGamePlan.halftimeOffenseFocus || "same").slice(0, 32),
        halftimeDefenseFocus: String(settings.franchiseGamePlan.halftimeDefenseFocus || "same").slice(0, 32),
        defensiveFront: String(settings.franchiseGamePlan.defensiveFront || settings.franchiseDefensivePlan?.front || "base").slice(0, 32),
        coverageShell: String(settings.franchiseGamePlan.coverageShell || settings.franchiseDefensivePlan?.coverage || "man").slice(0, 32),
        pressure: String(settings.franchiseGamePlan.pressure || settings.franchiseDefensivePlan?.pressure || "balanced").slice(0, 32),
        safetyHelp: String(settings.franchiseGamePlan.safetyHelp || settings.franchiseDefensivePlan?.safetyHelp || "none").slice(0, 32),
        halftimeCoverage: String(settings.franchiseGamePlan.halftimeCoverage || "same").slice(0, 32)
      } : {},
      franchiseRoutePackageIndex: 0,
      franchisePlayCallIndex: 0,
      franchiseCustomPlaybook: franchiseMode && settings.franchiseControlMode === "full-team" ? franchiseCustomPlaybook : [],
      franchiseSelectedCustomPlayId: null,
      franchiseUserSocketId: franchiseMode ? socket.id : null,
      franchiseControlledPlayerId: null,
      franchiseHomeTeam: settings.franchiseHomeGame === false ? "B" : "A",
      careerMode,
      careerPlayerPosition: careerMode ? careerPlayerPosition : null,
      careerPlayerName: careerMode ? careerPlayerName : null,
      careerPlayerRatings: careerMode ? sanitizeCareerPlayerRatings(settings.careerPlayerRatings, careerPlayerPosition) : null,
      careerTeamName: careerMode ? cleanChatName(settings.careerTeamName || "Career Team") : null,
      careerOpponentName: careerMode ? cleanChatName(settings.careerOpponentName || "Opponent") : null,
      careerAdaptation: careerMode ? sanitizeCareerAdaptation(settings.careerAdaptation, careerPlayerPosition) : null,
      franchiseAdaptiveProfile: franchiseMode ? sanitizeFranchiseAdaptiveProfile(settings.franchiseAdaptiveProfile) : null,
      adaptiveAI: { recentTargets: [], recentRoutes: [], recentPassDepth: [], targetCounts: {} },
      aiCBAssignments: Object.create(null),
      careerFirstPossession: careerMode ? (Math.random() < 0.5 ? "A" : "B") : null,
      careerFlipField: Boolean(careerMode && settings.careerFlipField),
      franchiseFlipField: Boolean(franchiseMode && settings.franchiseFlipField),
      franchiseFirstPossession: franchiseMode && (settings.franchiseFirstPossession === "A" || settings.franchiseFirstPossession === "B")
        ? settings.franchiseFirstPossession
        : "A",
      franchiseRosterNames: franchiseMode ? franchiseRosterNames : null,
      franchisePlayerEffects: franchiseMode ? franchisePlayerEffects : {},
      franchisePlayerRatings: franchiseMode ? franchisePlayerRatings : {},
      franchiseRouteChangeLocked: Boolean(franchiseMode && settings.franchiseRouteChangeLocked),
      franchiseOffensePlayerName: franchiseMode && settings.franchiseControlMode !== "full-team" ? selectedFranchiseOffenseName : null,
      franchiseOffensePlayerRole: franchiseMode && settings.franchiseControlMode !== "full-team" ? selectedFranchiseOffenseRole : null,
      franchiseDefensePlayerName: franchiseMode && settings.franchiseControlMode !== "full-team" ? selectedFranchiseDefenseName : null,
      franchiseOffensePlayerId: franchiseMode && settings.franchiseOffensePlayerId
        ? String(settings.franchiseOffensePlayerId).slice(0, 120)
        : null,
      franchiseDefensePlayerId: franchiseMode && settings.franchiseDefensePlayerId
        ? String(settings.franchiseDefensePlayerId).slice(0, 120)
        : null,
      franchisePlayerNumber: franchiseMode && Number.isFinite(Number(settings.franchisePlayerNumber))
        ? Math.max(0, Math.min(99, Math.floor(Number(settings.franchisePlayerNumber))))
        : null,
      franchisePresentation: franchiseMode ? {
        kickoffTime: ["noon", "afternoon", "night"].includes(settings.franchiseKickoffTime) ? settings.franchiseKickoffTime : "noon",
        weather: ["clear", "rain", "snow"].includes(settings.franchiseWeather) ? settings.franchiseWeather : "clear",
        week: Math.max(1, Math.min(18, Number(settings.franchiseWeek) || 1)),
        homeTeam: settings.franchiseHomeGame === false ? "B" : "A",
        fanbase: Math.max(25, Math.min(99, Number(settings.franchiseFanbase) || 65)),
        opponentFanbase: Math.max(55, Math.min(92, Number(settings.franchiseOpponentFanbase) || 74)),
        event: ["thanksgiving", "christmas", "playoff", "superbowl"].includes(String(settings.franchiseEvent || "")) ? String(settings.franchiseEvent) : ""
      } : null,
      hasStartedGame: false,
      introActive: false,
      introCompleted: false,
      introTimer: null,
      coinTossPending: Boolean(franchiseMode),
      coinTossPresented: false,
      coinTossWinner: null,
      secondHalfReceivingTeam: null,
      halftimePending: false,
      halftimeComplete: false,
      halftimeResumeSpot: null,

      chatMessages: [],
      chatNames: {},
      nextChatNumber: 1,
      nextChatMessageId: 1,

      aiReceiverAEnabled: franchiseMode || careerMode || Boolean(settings.aiReceiverAEnabled),
      aiCornerbackAEnabled: franchiseMode || careerMode || Boolean(settings.aiCornerbackAEnabled),
      aiReceiverBEnabled: franchiseMode || careerMode || Boolean(settings.aiReceiverBEnabled),
      aiCornerbackBEnabled: franchiseMode || careerMode || Boolean(settings.aiCornerbackBEnabled),

      autoQB: {
        id: "AUTO_QB",
        name: "AI Quarterback",
        team: "A",
        role: "qb",
        position: "QB",
        jerseyNumber: 1,
        x: FIELD_START - QB_OFFSET,
        y: 250,
        isAutomatic: true,
        appearance: defaultAppearance()
      },

      nextJoinOrder: 0,
      playStarted: false,
      playEnded: false,
      countdownStarted: false,
      hasCaughtBall: false,
      ballInFlight: false,
      ballCarrier: null,
      ballCarrierType: null,
      ballPosition: null,
      passTarget: null,
      passTargetReceiverId: null,
      interceptionSpot: null,
      interceptionPauseUntil: 0,
      aiPassAt: 0,

      down: 1,
      yardsToGo: 40,
      lineOfScrimmage: FIELD_START,
      midfieldReached: false,
      driveOver: false,

      teamAScore: 0,
      teamBScore: 0,
      possessionTeam: "A",
      quarter: 1,
      overtime: false,
      overtimeNumber: 0,
      possessionsCompleted: { A: false, B: false },

      gameOver: false,
      gameWinner: null,
      qbTimeLeft: QB_CLOCK_SECONDS,

      fieldGoalDecisionPending: false,
      fieldGoalMode: false,
      fieldGoalDecisionMade: false,
      fieldGoalDistance: 0,
      aiFourthDownDecisionPending: false,
      aiFourthDownTimer: null
    };

    if (careerMode) {
      room.players[socket.id] = {
        id: socket.id,
        team: "A",
        offensiveRole: careerPlayerPosition === "QB" ? "qb" : "wr",
        role: careerPlayerPosition === "QB" ? "qb" : "wr",
        careerPosition: careerPlayerPosition,
        isCareerPlayer: true,
        x: 65,
        y: 250,
        vx: 0,
        vy: 0,
        lastMoveAt: Date.now(),
        ready: true,
        joinOrder: room.nextJoinOrder++,
        accountUserId: socket.data.accountUserId || null,
        speedMultiplier: 1,
        appearance: sanitizeAppearance(settings.careerAppearance || room.pendingAppearances[socket.id])
      };
    }

    createAIPlayers(room);

    if (franchiseMode) {
      // Keep a hidden coach/avatar entry even when both selections are NONE.
      // It lets the user advance the fully simulated game with Space, while
      // getVisiblePlayers hides the avatar whenever its role is inactive.
      room.players[socket.id] = {
        id: socket.id,
        team: "A",
        offensiveRole: room.franchiseFullTeamMode ? "none" : (selectedFranchiseOffenseRole || "cb"),
        role: room.franchiseFullTeamMode ? "inactive" : (selectedFranchiseOffenseRole || "cb"),
        x: 65,
        y: 250,
        vx: 0,
        vy: 0,
        lastMoveAt: Date.now(),
        ready: true,
        joinOrder: room.nextJoinOrder++,
        accountUserId: socket.data.accountUserId || null,
        franchiseOffenseSpeedMultiplier: Math.max(0.88, Math.min(1.04, Number(
          room.franchisePlayerEffects?.[selectedFranchiseOffenseName]?.speedMultiplier
        ) || 1)),
        franchiseDefenseSpeedMultiplier: Math.max(0.88, Math.min(1.04, Number(
          room.franchisePlayerEffects?.[selectedFranchiseDefenseName]?.speedMultiplier
        ) || 1)),
        speedMultiplier: 1,
        jerseyNumber: room.franchisePlayerNumber,
        appearance: sanitizeAppearance(settings.franchiseAppearance || room.pendingAppearances[socket.id])
      };
    }

    startNewRoomGame(room);

    rooms[code] = room;

    room.aiTimer = setInterval(
      () => updateAI(room),
      50
    );

    socket.join(code);
    socket.data.roomCode = code;

    assignChatName(
      room,
      socket,
      franchiseMode ? franchiseChatName : careerMode ? careerPlayerName : settings.chatName
    );

    if (typeof callback === "function") {
      callback({ success: true, code });
    }

    socket.emit("roomCreated", {
      code,
      gameMode: room.gameMode,
      franchiseMode: room.franchiseMode,
      careerMode: room.careerMode,
      careerPlayerPosition: room.careerPlayerPosition,
      presentation: room.franchisePresentation
    });

    if (room.franchiseMode || room.careerMode) {
      // Restore the original one-player-at-a-time tunnel entrance. Each
      // starter runs out individually; only the two roster stars get the
      // gold star-introduction treatment. The overhead field is not used.
      startPregameIntroductions(room);
    } else {
      updateRoom(room);
    }
  });

  socket.on("joinRoom", (code, callback) => {
    const room = getRoom(code);

    if (!room) {
      const message = "Room not found.";

      if (typeof callback === "function") {
        callback({ success: false, message });
      }

      socket.emit("joinError", message);
      return;
    }

    if (
      room.hasStartedGame ||
      room.introActive ||
      room.playStarted ||
      room.countdownStarted ||
      room.driveOver ||
      room.gameOver
    ) {
      const message = "The game has already started.";

      if (typeof callback === "function") {
        callback({ success: false, message });
      }

      socket.emit("joinError", message);
      return;
    }

    if (Object.keys(room.players).length >= MAX_PLAYERS) {
      const message = "Room is full.";

      if (typeof callback === "function") {
        callback({ success: false, message });
      }

      socket.emit("joinError", message);
      return;
    }

    socket.join(room.code);
    socket.data.roomCode = room.code;

    assignChatName(room, socket, "");

    if (typeof callback === "function") {
      callback({
        success: true,
        code: room.code,
        gameMode: room.gameMode
      });
    }

    socket.emit("roomJoined", {
      code: room.code,
      gameMode: room.gameMode
    });

    updateRoom(room);
  });

  // Save appearance even if the player has not selected a team yet.
  socket.on("updateAppearance", rawAppearance => {
    const room = getRoom(socket.data.roomCode);

    if (!room || room.playStarted) return;

    const appearance = sanitizeAppearance(rawAppearance);

    room.pendingAppearances[socket.id] = appearance;

    if (room.players[socket.id]) {
      room.players[socket.id].appearance = appearance;
    }

    socket.emit("appearanceSaved", appearance);
    updateRoom(room);
  });

  socket.on("setLobbyChatName", requestedName => {
    const room = getRoom(socket.data.roomCode);

    if (!room || room.hasStartedGame) return;

    const name = cleanChatName(requestedName);

    if (name) {
      room.chatNames[socket.id] = name;
    }

    socket.emit(
      "lobbyChatName",
      room.chatNames[socket.id] || "Player"
    );

    // Refresh the player data so every client's nameplate updates immediately.
    updateRoom(room);
  });

  socket.on("sendLobbyChat", rawMessage => {
    const room = getRoom(socket.data.roomCode);

    if (!room || room.hasStartedGame) return;

    const now = Date.now();

    if (
      socket.data.lastLobbyChatAt &&
      now - socket.data.lastLobbyChatAt < 300
    ) {
      return;
    }

    const messageText = String(
      typeof rawMessage === "object"
        ? rawMessage.text || ""
        : rawMessage || ""
    )
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);

    if (!messageText) return;

    socket.data.lastLobbyChatAt = now;

    if (!room.chatNames[socket.id]) {
      assignChatName(room, socket, "");
    }

    const message = {
      id: room.nextChatMessageId++,
      name: room.chatNames[socket.id],
      text: messageText,
      timestamp: now
    };

    room.chatMessages.push(message);

    if (room.chatMessages.length > 40) {
      room.chatMessages.shift();
    }

    io.to(room.code).emit("lobbyChatMessage", message);
  });

  socket.on("selectTeam", team => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      room.hasStartedGame ||
      room.playStarted ||
      room.countdownStarted ||
      room.driveOver
    ) return;

    if (!["A", "B"].includes(team)) return;

    let player = room.players[socket.id];

    if (!player) {
      if (Object.keys(room.players).length >= MAX_PLAYERS) return;

      player = {
        id: socket.id,
        team,
        offensiveRole: null,
        role: null,
        x: 65,
        y: 250,
        vx: 0,
        vy: 0,
        lastMoveAt: Date.now(),
        ready: false,
        joinOrder: room.nextJoinOrder++,
        accountUserId: socket.data.accountUserId || null,
        appearance: sanitizeAppearance(
          room.pendingAppearances[socket.id]
        )
      };

      room.players[socket.id] = player;
    } else {
      player.team = team;
      player.ready = false;
      player.offensiveRole = null;
    }

    syncRoles(room);
    updateRoom(room);
  });

  socket.on("selectRole", role => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      room.hasStartedGame ||
      room.playStarted ||
      room.countdownStarted ||
      room.driveOver
    ) return;

    if (!["qb", "wr", "alltimeqb"].includes(role)) return;

    const player = room.players[socket.id];

    if (!player || !player.team) {
      socket.emit("roleError", "Choose a team first.");
      return;
    }

    if (role === "alltimeqb") {
      const anotherQB = Object.values(room.players).some(
        p =>
          p.id !== socket.id &&
          ["qb", "alltimeqb"].includes(p.offensiveRole)
      );

      if (anotherQB) {
        socket.emit(
          "roleError",
          "A regular QB is already selected. Remove that QB before selecting the All-Time QB."
        );
        return;
      }
    } else {
      const existingAllTimeQB = Object.values(room.players).some(
        p =>
          p.id !== socket.id &&
          p.offensiveRole === "alltimeqb"
      );

      if (existingAllTimeQB && role === "qb") {
        socket.emit(
          "roleError",
          "The All-Time QB already fills the QB position for both teams."
        );
        return;
      }

      const roleCount = Object.values(room.players).filter(
        p =>
          p.team === player.team &&
          p.offensiveRole === role &&
          p.id !== socket.id
      ).length;

      const roleLimit = role === "qb" ? 1 : 2;

      if (roleCount >= roleLimit) {
        socket.emit(
          "roleError",
          "That offensive position is full on your team."
        );
        return;
      }
    }

    player.offensiveRole = role;
    player.ready = false;

    syncRoles(room);
    updateRoom(room);
  });

  socket.on("setAIOptions", settings => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      room.hasStartedGame ||
      room.playStarted ||
      room.countdownStarted ||
      room.driveOver
    ) return;

    room.aiReceiverAEnabled = Boolean(
      settings?.aiReceiverAEnabled
    );

    room.aiCornerbackAEnabled = Boolean(
      settings?.aiCornerbackAEnabled
    );

    room.aiReceiverBEnabled = Boolean(
      settings?.aiReceiverBEnabled
    );

    room.aiCornerbackBEnabled = Boolean(
      settings?.aiCornerbackBEnabled
    );

    createAIPlayers(room);
    resetPositions(room);
    updateRoom(room);
  });

  socket.on("setReady", ready => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      room.hasStartedGame ||
      room.playStarted ||
      room.countdownStarted ||
      room.playEnded ||
      room.driveOver ||
      room.gameOver ||
      room.fieldGoalDecisionPending ||
      room.fieldGoalMode
    ) return;

    const player = room.players[socket.id];

    if (!player || !player.team || !player.offensiveRole) {
      socket.emit(
        "readyError",
        "Choose a team and offensive position first."
      );
      return;
    }

    player.ready = Boolean(ready);
    updateRoom(room);
  });

  socket.on("coinTossChoice", data => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players?.[socket.id];
    if (!room || !room.franchiseMode || !room.coinTossPending || !player || player.team !== room.coinTossWinner) return;
    if (room.franchiseUserSocketId && room.franchiseUserSocketId !== socket.id) return;
    completeFranchiseCoinToss(room, room.coinTossWinner, data?.choice === "defer" ? "defer" : "receive");
  });

  socket.on("resumeHalftime", data => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players?.[socket.id];
    if (!room || !room.franchiseMode || !room.halftimePending || !player || player.team !== "A") return;
    const allowedOffense = new Set(["balanced", "attack-secondary", "quick-game", "establish-run", "attack-deep"]);
    const allowedDefense = new Set(["balanced", "contain-qb", "bracket-wr1", "pressure-qb", "stop-run"]);
    const offenseFocus = allowedOffense.has(String(data?.offenseFocus || "")) ? String(data.offenseFocus) : "balanced";
    const defenseFocus = allowedDefense.has(String(data?.defenseFocus || "")) ? String(data.defenseFocus) : String(room.franchiseGamePlan?.defenseFocus || "balanced");
    const defensePlan = sanitizeFranchiseDefensivePlan(data?.defensivePlan || room.franchiseDefensivePlan);
    room.franchiseGamePlan = { ...(room.franchiseGamePlan || {}), offenseFocus, defenseFocus, halftimeApplied: true };
    room.franchiseDefensivePlan = defensePlan;
    room.franchiseCoverageScheme = defensePlan.coverage;
    room.halftimePending = false;
    room.halftimeComplete = true;
    room.driveOver = false;
    const spot = Number.isFinite(Number(room.halftimeResumeSpot)) ? Number(room.halftimeResumeSpot) : getOwnEnd(room.possessionTeam, room);
    resetDriveAt(room, spot);
    syncRoles(room);
    resetPositions(room);
    if (room.franchiseFullTeamMode && room.possessionTeam !== "A") assignFullTeamCoverage(room);
    for (const p of Object.values(room.players || {})) p.ready = true;
    io.to(room.code).emit("halftimePresentationEnd", { possessionTeam: room.possessionTeam, quarter: room.quarter });
    updateRoom(room);
  });

  socket.on("requestPunt", () => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players?.[socket.id];
    if (!room || isClassic(room) || !room.fieldGoalDecisionPending || room.down !== 4 || !player || player.team !== room.possessionTeam) return;
    executeGridironPunt(room, room.possessionTeam, socket.id);
  });

  socket.on("requestStartPlay", () => {
    const room = getRoom(socket.data.roomCode);

    if (!room) return;

    const player = room.players[socket.id];
    if (!player) return;

    if (
      room.playStarted ||
      room.countdownStarted ||
      room.playEnded ||
      room.driveOver ||
      room.gameOver ||
      room.fieldGoalMode ||
      room.fieldGoalDecisionPending ||
      room.coinTossPending ||
      room.halftimePending
    ) return;

    if (!allPlayersReady(room)) {
      socket.emit(
        "startError",
        "Everyone must be READY before the play can start."
      );
      return;
    }

    const isAllTimeQB =
      player.offensiveRole === "alltimeqb";

    // In a solo room, the only human player can start every play,
    // even when their team is defending and the offense is AI-controlled.
    const isOnlyHumanPlayer =
      Object.keys(room.players).length === 1;

    const hasHumanOffense = Object.values(room.players).some(p =>
      p.team === room.possessionTeam ||
      p.offensiveRole === "alltimeqb"
    );
    const offenseIsAIOnly = !hasHumanOffense;

    if (
      !isAllTimeQB &&
      player.team !== room.possessionTeam &&
      !isOnlyHumanPlayer &&
      !offenseIsAIOnly
    ) {
      socket.emit(
        "startError",
        "Only the offense or the All-Time QB can press Space to start the play."
      );
      return;
    }

    if (room.introActive) {
      clearTimeout(room.introTimer);
      room.introTimer = null;
      room.introActive = false;
      io.to(room.code).emit("pregameIntroductionsEnd", { skipped: true });
    }
    room.introCompleted = true;
    startCountdown(room);
  });

  socket.on("skipPregameIntroductions", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || room.gameOver || room.playStarted) return;

    // Be tolerant of a timing race where the presentation timer has just
    // completed. A skip request should still ensure kickoff begins rather
    // than merely hiding the client-side presentation.
    if (room.introActive) {
      clearTimeout(room.introTimer);
      room.introTimer = null;
      room.introActive = false;
      io.to(room.code).emit("pregameIntroductionsEnd", { skipped: true });
    }

    room.introCompleted = true;
    updateRoom(room);
    startCountdown(room);
  });

  socket.on("audibleAI", data => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players[socket.id];

    if (
      !room ||
      !player ||
      room.playStarted ||
      room.countdownStarted ||
      room.playEnded ||
      room.gameOver ||
      room.interceptionReturn
    ) return;

    const crowd = getFranchiseCrowdState(room);
    if (room.franchiseMode && crowd?.disruption && room.possessionTeam !== crowd.homeTeam) {
      socket.emit("audibleResult", {
        success: false,
        message: "THE CROWD IS TOO LOUD! Your offense cannot change the route right now."
      });
      return;
    }

    if (room.franchiseMode && room.franchiseRouteChangeLocked) {
      socket.emit("audibleResult", {
        success: false,
        message: "The offense's routes are locked for this game after a broken player promise."
      });
      return;
    }

    const controlledPlayer = room.franchiseFullTeamMode ? ensureFranchiseControlledPlayer(room) : player;
    const isHumanQB = getEffectiveRole(room, controlledPlayer) === "qb";
    const canCallForAIQB =
      !hasHumanQB(room) &&
      controlledPlayer?.team === room.possessionTeam &&
      getEffectiveRole(room, controlledPlayer) === "qb";

    if (!isHumanQB && !canCallForAIQB) {
      socket.emit("audibleResult", {
        success: false,
        message: "Only the offense's QB can audible the AI receiver."
      });
      return;
    }

    const requestedSlot = Number(data?.slot);
    const receiverSlot = requestedSlot === 2 ? 2 : 1;
    const receiver = getAIReceiver(room, room.possessionTeam, receiverSlot);
    if (!receiver) {
      socket.emit("audibleResult", {
        success: false,
        message: receiverSlot === 2
          ? "Your offense does not have a Receiver 2 to audible."
          : "Your offense does not have a Receiver 1 to audible."
      });
      return;
    }

    const route = chooseAIRoute(receiver.route?.name);
    room.pendingAIRoutes = room.pendingAIRoutes && typeof room.pendingAIRoutes === "object"
      ? room.pendingAIRoutes
      : {};
    room.pendingAIRoutes[receiverSlot] = route;
    if (receiverSlot === 1) room.pendingAIRoute = route;
    setAIRoute(receiver, route);

    socket.emit("audibleResult", {
      success: true,
      message: `AUDIBLE! ${receiver.name || `RECEIVER ${receiverSlot}`}: ${route.name}`
    });

    updateRoom(room);
  });

  socket.on("franchiseSetCoverage", data => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players?.[socket.id];
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !player || room.possessionTeam === "A" || room.playStarted || room.countdownStarted) return;
    const scheme = normalizeFullTeamCoverageScheme(data?.scheme);
    room.franchiseDefensivePlan = sanitizeFranchiseDefensivePlan({ ...(room.franchiseDefensivePlan || {}), coverage: scheme });
    room.franchiseCoverageScheme = scheme;
    assignFullTeamCoverage(room);
    socket.emit("franchiseCoverageChanged", { success: true, scheme, label: FULL_TEAM_COVERAGE_LABELS[scheme] });
    updateRoom(room);
  });

  socket.on("franchiseCycleCoverage", () => {
    const room = getRoom(socket.data.roomCode);
    const player = room?.players?.[socket.id];
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !player || room.possessionTeam === "A" || room.playStarted || room.countdownStarted) return;
    const schemes = ["man", "cover2", "cover3", "cover4"];
    const current = normalizeFullTeamCoverageScheme(room.franchiseCoverageScheme || "man");
    const next = schemes[(schemes.indexOf(current) + 1) % schemes.length];
    room.franchiseDefensivePlan = sanitizeFranchiseDefensivePlan({ ...(room.franchiseDefensivePlan || {}), coverage: next });
    room.franchiseCoverageScheme = next;
    assignFullTeamCoverage(room);
    socket.emit("franchiseCoverageChanged", { success: true, scheme: next, label: FULL_TEAM_COVERAGE_LABELS[next] });
    updateRoom(room);
  });

  socket.on("franchiseCyclePlayCall", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !room.players[socket.id]) return;
    if (room.franchiseUserSocketId !== socket.id || room.possessionTeam !== "A" || room.playStarted || room.countdownStarted || room.playEnded || room.gameOver || room.interceptionReturn) return;
    advanceFranchisePlayCall(room);
    socket.emit("franchisePlayCallChanged", { success: true, label: getCurrentFullTeamPlayCall(room).label });
    updateRoom(room);
  });

  socket.on("franchiseCycleRoutePackage", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !room.players[socket.id]) return;
    if (room.franchiseUserSocketId !== socket.id || room.possessionTeam !== "A" || room.playStarted || room.countdownStarted || room.playEnded || room.gameOver || room.interceptionReturn) return;
    advanceFranchisePlayCall(room);
    socket.emit("franchisePlayCallChanged", { success: true, label: getCurrentFullTeamPlayCall(room).label });
    updateRoom(room);
  });

  socket.on("franchiseSelectCustomPlay", rawPlayId => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !room.players[socket.id]) return;
    if (room.franchiseUserSocketId !== socket.id || room.possessionTeam !== "A" || room.playStarted || room.countdownStarted || room.playEnded || room.gameOver || room.interceptionReturn) return;
    const playId = String(rawPlayId || "").slice(0, 100);
    if (!playId) {
      room.franchiseSelectedCustomPlayId = null;
      room.franchisePlayCallIndex = 0;
    } else {
      const play = (room.franchiseCustomPlaybook || []).find(item => item.id === playId);
      if (!play) return;
      room.franchiseSelectedCustomPlayId = play.id;
    }
    room.currentPlayCall = getCurrentFullTeamPlayCall(room).label;
    assignNextAIRoute(room);
    socket.emit("franchisePlayCallChanged", { success: true, label: room.currentPlayCall });
    updateRoom(room);
  });

  socket.on("franchiseSwitchPlayer", () => {
    const room = getRoom(socket.data.roomCode);
    if (!room || !room.franchiseMode || !room.franchiseFullTeamMode || !room.players[socket.id]) return;
    if (room.interceptionReturn || room.playEnded || room.gameOver) return;
    const options = getFranchiseControlOptions(room);
    if (options.length < 2) {
      socket.emit("franchiseControlChanged", { success: false, message: "There is no other player available to switch to on this side of the ball." });
      return;
    }
    const currentIndex = options.findIndex(item => item.id === room.franchiseControlledPlayerId);
    const next = options[(currentIndex + 1 + options.length) % options.length];
    room.franchiseControlledPlayerId = next.id;
    const controlled = getPlayer(room, next.id);
    if (controlled) {
      controlled.vx = 0;
      controlled.vy = 0;
      controlled.lastMoveAt = Date.now();
    }
    socket.emit("franchiseControlChanged", { success: true, id: next.id, name: next.name, role: next.role });
    updateRoom(room);
  });

  socket.on("playerMove", data => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      !data ||
      !room.playStarted ||
      room.playEnded ||
      Date.now() < (room.interceptionPauseUntil || 0)
    ) return;

    const player = room.franchiseFullTeamMode
      ? ensureFranchiseControlledPlayer(room)
      : room.players[socket.id];
    if (!player) return;

    syncRoles(room);
    const activeRole = getEffectiveRole(room, player);
    if (activeRole === "inactive") return;

    let x = Number(data.x);
    let y = Number(data.y);

    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    const direction = getDirection(room.possessionTeam, room);

    let minX = FIELD_MIN_X;
    let maxX = FIELD_MAX_X;

    if (activeRole === "qb") {
      if (direction === 1) {
        maxX = Math.max(
          minX,
          room.lineOfScrimmage - QB_LINE_GAP
        );
      } else {
        minX = Math.min(
          maxX,
          room.lineOfScrimmage + QB_LINE_GAP
        );
      }
    }

    x = Math.max(minX, Math.min(maxX, x));
    y = Math.max(20, Math.min(480, y));

    const now = Date.now();

    const elapsed = Math.max(
      0.016,
      Math.min(0.14, (now - (player.lastMoveAt || now - 40)) / 1000)
    );

    // Movement is server-bounded with a small packet-jitter allowance.
    // This keeps the new acceleration feel fair without allowing teleports.
    const movementRatingMultiplier = Math.max(0.90, Math.min(1.12, Number(player.speedMultiplier) || 1)) * getRatedSpeedMultiplier(room, player);
    const maximumStep = 184 * movementRatingMultiplier * elapsed + 2.4;
    const requestedDistance = Math.hypot(x - player.x, y - player.y);
    if (requestedDistance > maximumStep && requestedDistance > 0) {
      const ratio = maximumStep / requestedDistance;
      x = player.x + (x - player.x) * ratio;
      y = player.y + (y - player.y) * ratio;
    }

    let vx = (x - player.x) / elapsed;
    let vy = (y - player.y) / elapsed;

    const velocity = Math.hypot(vx, vy);

    if (velocity > 600) {
      vx = (vx / velocity) * 600;
      vy = (vy / velocity) * 600;
    }

    player.vx = player.vx * 0.35 + vx * 0.65;
    player.vy = player.vy * 0.35 + vy * 0.65;

    player.x = x;
    player.y = y;
    player.lastMoveAt = now;

    io.to(room.code).volatile.emit("playerMoved", {
      id: player.id,
      x: player.x,
      y: player.y
    });

    checkForTackle(room);
    if (room.franchiseFullTeamMode && activeRole === "cb" && checkForQuarterbackSack(room, player)) return;
  });

  socket.on("passToPoint", data => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      !room.playStarted ||
      room.playEnded ||
      Date.now() < (room.interceptionPauseUntil || 0)
    ) return;

    if (room.franchiseFullTeamMode) syncRoles(room);
    const player = room.franchiseFullTeamMode
      ? ensureFranchiseControlledPlayer(room)
      : room.players[socket.id];

    if (room.franchiseFullTeamMode && player && player.id === room.autoQB?.id) {
      // The automatic Franchise QB is a normal controllable field player in
      // Full Team mode. Keep its role/team synced before validating a throw.
      room.autoQB.role = "qb";
      room.autoQB.position = "QB";
      room.autoQB.team = room.possessionTeam;
    }

    if (
      !player ||
      getEffectiveRole(room, player) !== "qb" ||
      (
        player.offensiveRole !== "alltimeqb" &&
        player.team !== room.possessionTeam
      )
    ) return;

    if (
      !data ||
      !Number.isFinite(Number(data.x)) ||
      !Number.isFinite(Number(data.y))
    ) return;

    throwPass(
      room,
      {
        x: Number(data.x),
        y: Number(data.y)
      },
      Boolean(data.bullet),
      null,
      player.id
    );
  });

  socket.on("callForPass", data => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      !room.playStarted ||
      room.playEnded ||
      room.ballInFlight ||
      room.hasCaughtBall ||
      hasHumanQB(room)
    ) return;

    const caller = room.franchiseFullTeamMode
      ? ensureFranchiseControlledPlayer(room)
      : room.players[socket.id];

    if (
      !caller ||
      caller.team !== room.possessionTeam ||
      getEffectiveRole(room, caller) !== "wr"
    ) return;

    const isBullet = Boolean(data && data.bullet);
    let targetReceiver = caller;

    if (data && (data.target === "ai" || data.target === "ai2")) {
      targetReceiver = getAIReceiver(room, room.possessionTeam, data.target === "ai2" ? 2 : 1);
      if (!targetReceiver) return;
    }

    const qb = getQB(room);
    if (!qb) return;

    const target = calculateLeadTarget(
      targetReceiver,
      qb.x,
      qb.y,
      isBullet
    );

    throwPass(room, target, isBullet, targetReceiver.id);
  });

  socket.on("chooseFieldGoal", attempt => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      isClassic(room) ||
      !room.fieldGoalDecisionPending ||
      room.gameOver
    ) return;

    const decisionPlayer = room.players[socket.id];
    if (!decisionPlayer || decisionPlayer.team !== room.possessionTeam) return;

    room.fieldGoalDecisionPending = false;

    if (Boolean(attempt)) {
      room.fieldGoalMode = true;

      room.fieldGoalDistance = Math.round(
        getDistanceToTargetYards(
          room.possessionTeam,
          room.lineOfScrimmage,
          room
        ) + 17
      );

      const timing = getFieldGoalTiming(room, room.fieldGoalDistance, room.possessionTeam);
      const payload = {
        possessionTeam: room.possessionTeam,
        distance: room.fieldGoalDistance,
        lineOfScrimmage: room.lineOfScrimmage,
        offenseDirection: getDirection(room.possessionTeam, room),
        idealPower: timing.idealPower,
        tolerance: timing.tolerance
      };
      for (const player of Object.values(room.players || {}).filter(p => p.team === room.possessionTeam)) {
        io.to(player.id).emit("fieldGoalMode", payload);
      }

      updateRoom(room);
    } else {
      room.fieldGoalMode = false;
      room.fieldGoalDecisionMade = true;

      for (const player of Object.values(room.players || {}).filter(p => p.team === room.possessionTeam)) io.to(player.id).emit("fieldGoalDecisionClosed");
      updateRoom(room);
    }
  });

  socket.on("fieldGoal", accuracy => {
    const room = getRoom(socket.data.roomCode);

    if (
      !room ||
      isClassic(room) ||
      !room.fieldGoalMode ||
      room.gameOver
    ) return;

    const kickingPlayer = room.players[socket.id];
    if (!kickingPlayer || kickingPlayer.team !== room.possessionTeam) return;

    const power = Number(accuracy);

    if (
      !Number.isFinite(power) ||
      power < 0 ||
      power > 1
    ) return;

    const distanceYards = getDistanceToTargetYards(
      room.possessionTeam,
      room.lineOfScrimmage,
      room
    ) + 17;
    const timing = getFieldGoalTiming(room, distanceYards, room.possessionTeam);
    const made = Math.abs(power - timing.idealPower) <= timing.tolerance;
    const kickerName = getPlayerStatName(room, socket.id);
    completeFieldGoalAttempt(room, made, distanceYards, kickerName, socket.id);
  });

  socket.on("restartDrive", () => {
    const room = getRoom(socket.data.roomCode);

    if (!room || !room.driveOver || room.gameOver) return;

    clearQBTimer(room);
    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    room.driveOver = false;
    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;

    resetDriveAt(room, getOwnEnd(room.possessionTeam, room));

    for (const player of Object.values(room.players)) {
      player.ready = Boolean(
        player.team && player.offensiveRole
      );
    }

    resetPositions(room);
    updateRoom(room);
  });

  socket.on("leaveRoom", () => {
    const room = getRoom(socket.data.roomCode);
    const roomCode = room?.code;

    if (!room) {
      socket.data.roomCode = null;
      return;
    }

    socket.leave(roomCode);
    delete room.players[socket.id];
    delete room.chatNames[socket.id];
    delete room.pendingAppearances[socket.id];
    clearQBTimer(room);
    clearInterval(room.countdownTimer);
    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    if (Object.keys(room.players).length === 0) {
      clearRoomTimers(room);
      delete rooms[roomCode];
    } else {
      for (const player of Object.values(room.players)) player.ready = false;
      room.playStarted = false;
      room.playEnded = false;
      room.countdownStarted = false;
      room.driveOver = false;
      room.gameOver = false;
      room.hasStartedGame = false;
      room.hasCaughtBall = false;
      room.ballInFlight = false;
      room.ballCarrier = null;
      room.ballPosition = null;
      room.passTarget = null;
      io.to(roomCode).emit("clearBall");
      updateRoom(room);
    }

    socket.data.roomCode = null;
  });

  socket.on("backToLobby", () => {
    const room = getRoom(socket.data.roomCode);

    if (!room) return;

    clearQBTimer(room);
    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);
    clearTimeout(room.touchdownTimer);
    clearInterval(room.countdownTimer);

    room.playStarted = false;
    room.playEnded = false;
    room.countdownStarted = false;
    room.driveOver = false;
    room.gameOver = false;
    room.hasStartedGame = false;
    room.teamAScore = 0;
    room.teamBScore = 0;

    startNewRoomGame(room);

    for (const player of Object.values(room.players)) {
      player.team = null;
      player.offensiveRole = null;
      player.role = null;
      player.ready = false;
      player.x = 65;
      player.y = 250;
      player.vx = 0;
      player.vy = 0;
    }

    createAIPlayers(room);

    io.to(room.code).emit("clearBall");
    io.to(room.code).emit("playerLeft");

    updateRoom(room);
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket.data.roomCode);

    if (!room) return;

    delete room.players[socket.id];
    delete room.chatNames[socket.id];
    delete room.pendingAppearances[socket.id];

    clearInterval(room.countdownTimer);
    clearTimeout(room.ballTimer);
    clearTimeout(room.nextPlayTimer);

    if (Object.keys(room.players).length === 0) {
      clearRoomTimers(room);
      delete rooms[room.code];
    } else {
      if (room.interceptionReturn) {
        room.possessionTeam = room.returningTeam || room.possessionTeam;
      }

      room.interceptionReturn = false;
      room.returningTeam = null;
      room.interceptionOffense = null;
      room.interceptionReturnStartedAt = 0;
      room.interceptionPauseUntil = 0;

      room.playStarted = false;
      room.playEnded = false;
      room.countdownStarted = false;
      room.hasCaughtBall = false;
      room.ballInFlight = false;
      room.ballCarrier = null;
      room.ballPosition = null;
      room.passTarget = null;
      room.interceptionSpot = null;
      room.driveOver = false;
      room.fieldGoalDecisionPending = false;
      room.fieldGoalMode = false;
      room.fieldGoalDecisionMade = false;

      clearQBTimer(room);

      io.to(room.code).emit("clearBall");

      for (const player of Object.values(room.players)) {
        player.ready = false;
      }

      io.to(room.code).emit("playerLeft");
      updateRoom(room);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
