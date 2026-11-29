import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { analyzeRounds } from "./analytics/engine.js";
import { buildNextFlightEstimate } from "./analytics/next-flight.js";
import { analyzeIntelligence } from "./analytics/intelligence.js";
import { analyzePatterns } from "./analytics/patterns.js";
import { assessDataQuality } from "./analytics/quality.js";
import { buildAgentReport } from "./analytics/agents.js";
import { readAllRecords, persistUniqueRecords, persistPrediction, resolvePendingPredictions, checkStorage, storageMode, persistentStorage } from "./storage.js";

const PORT = Number(process.env.PORT || 8080);
const INGEST_TOKEN = process.env.INGEST_API_TOKEN || "";
const MANUAL_CAPTURE_TOKEN = process.env.MANUAL_CAPTURE_TOKEN || "";
const ADMIN_ACTIVATION_TOKEN = process.env.ADMIN_ACTIVATION_TOKEN || "";
const ACTIVATION_REQUIRED = process.env.ACTIVATION_REQUIRED === "true";
const ACTIVATION_SESSION_HOURS = Math.min(Math.max(Number(process.env.ACTIVATION_SESSION_HOURS || 24), 1), 168);
const activationAttempts = new Map();
const ALLOWED_SOURCES = new Set(
  (process.env.ALLOWED_SOURCES || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
);
const CORS_ORIGINS = new Set(
  (process.env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean)
);
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RETURNED_ROUNDS = 500;
const SOURCES = ["betway", "sportybet", "other-authorized-provider", "gamedata365", "user-import", "manual-observation"];

function json(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function activationCode() {
  // Human-readable, high-entropy code; plaintext is returned only at creation/redemption.
  return randomBytes(16).toString("hex").toUpperCase().match(/.{1,4}/g).join("-");
}

function supabaseAdminReady() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

async function activationDb(pathname, options = {}) {
  if (!supabaseAdminReady()) {
    const error = new Error("Activation requires configured persistent Supabase storage.");
    error.statusCode = 503;
    throw error;
  }
  const base = process.env.SUPABASE_URL.replace(/\\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await fetch(base + "/rest/v1/" + pathname, {
    ...options,
    headers: {
      apikey: key,
      authorization: "Bearer " + key,
      "content-type": "application/json",
      ...options.headers
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const error = new Error("Activation storage request failed.");
    error.statusCode = 503;
    throw error;
  }
  const body = await response.text();
  return body ? JSON.parse(body) : [];
}

function requestIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
}

function allowActivationAttempt(req) {
  const now = Date.now();
  const key = requestIp(req);
  const entry = activationAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (entry.resetAt <= now) {
    entry.count = 0;
    entry.resetAt = now + 15 * 60 * 1000;
  }
  entry.count += 1;
  activationAttempts.set(key, entry);
  if (activationAttempts.size > 2000) {
    for (const [ip, value] of activationAttempts) if (value.resetAt <= now) activationAttempts.delete(ip);
  }
  return entry.count <= 8;
}

async function validActivationSession(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\\s+([A-Fa-f0-9]{64})$/.exec(header);
  if (!match) return false;
  const rows = await activationDb(
    "app_activation_sessions?select=id,expires_at,revoked_at,app_activation_codes!inner(revoked_at)&token_hash=eq." +
    sha256(match[1]) + "&limit=1"
  );
  const row = rows[0];
  return Boolean(row && !row.revoked_at && !row.app_activation_codes?.revoked_at &&
    Date.parse(row.expires_at) > Date.now());
}

function timingSafeTokenMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && a.length > 0 && (awaitlessEqual(a, b));
}

function awaitlessEqual(a, b) {
  // Constant-time comparison for equal-length token buffers.
  let result = 0;
  for (let i = 0; i < a.length; i += 1) result |= a[i] ^ b[i];
  return result === 0;
}

function hasBearer(req, expected) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? timingSafeTokenMatch(match[1], expected) : false;
}

function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  return CORS_ORIGINS.has(origin) ? origin : false;
}

function applyCors(req, res) {
  const origin = allowedOrigin(req);
  if (origin === false) return false;
  if (origin) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-headers", "Authorization, Content-Type, X-Manual-Capture-Token");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  }
  return true;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Body must be valid JSON.");
    error.statusCode = 400;
    throw error;
  }
}

function normalizeRound(input, source) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Each round must be a JSON object." };
  }
  const roundId = String(input.roundId ?? "").trim();
  const multiplier = Number(input.multiplier);
  const game = String(input.game ?? "").trim().toLowerCase();
  const endedAt = String(input.endedAt ?? "");
  const time = Date.parse(endedAt);

  if (!roundId || roundId.length > 180) return { error: "roundId is required (max 180 characters)." };
  if (game && !["aviator", "high-flyer", "jetx"].includes(game)) return { error: "game must be aviator, high-flyer, or jetx when provided." };
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 100000000) {
    return { error: "multiplier must be a finite number from 1 to 100000000." };
  }
  if (!endedAt || !Number.isFinite(time)) return { error: "endedAt must be a valid ISO-compatible timestamp." };
  if (time > Date.now() + 5 * 60 * 1000) return { error: "endedAt is too far in the future." };

  return {
    record: {
      source,
      game: game || "aviator",
      roundId,
      multiplier,
      endedAt: new Date(time).toISOString(),
      receivedAt: new Date().toISOString()
    }
  };
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function runPostCrashPrediction(source, game) {
  const receivedAt = new Date().toISOString();
  await wait(5000);
  if (!persistentStorage) {
    return { status: "skipped", reason: "PERSISTENT_STORAGE_REQUIRED", receivedAt, delayMs: 5000 };
  }
  const records = await readAllRecords();
  const relevant = records
    .filter((row) => row.game === game && row.source === source)
    .sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
  const asOfAt = new Date().toISOString();
  const estimate = buildNextFlightEstimate(relevant, {
    asOfAt, maxFreshnessSeconds: 120, minSample: 30, maxSample: 200
  });
  if (estimate.status !== "estimate_available") {
    return { status: "unavailable", reason: estimate.reason, message: estimate.message, receivedAt, asOfAt, delayMs: 5000 };
  }
  const saved = await persistPrediction({
    game, source, as_of_at: estimate.asOfAt, display_timezone: "Africa/Gaborone",
    data_cutoff_round_id: estimate.dataCutoffRoundId,
    data_cutoff_ended_at: estimate.dataCutoffEndedAt,
    data_freshness_seconds: estimate.dataFreshnessSeconds,
    sample_size: estimate.sampleSize, model_version: estimate.modelVersion,
    prediction: estimate, status: "pending"
  });
  return {
    status: saved ? "estimate_saved" : "estimate_not_saved",
    predictionId: saved?.id || null,
    estimate,
    receivedAt,
    asOfAt,
    delayMs: 5000,
    timingNote: "Five-second delay is measured from collector receipt of the completed-round event, not from the game crash timestamp."
  };
}

function sourceHealth(records) {
  return SOURCES.map((source) => {
    const sourceRows = records.filter((r) => r.source === source);
    const latest = sourceRows.reduce((best, r) => {
      const t = Date.parse(r.endedAt);
      return Number.isFinite(t) && t > best ? t : best;
    }, 0);
    return {
      source,
      allowedForIngestion: ALLOWED_SOURCES.has(source),
      status: sourceRows.length === 0 ? "NO_DATA" : "RECORDED_DATA",
      records: sourceRows.length,
      lastRoundAt: latest ? new Date(latest).toISOString() : null,
      liveFeedVerified: false
    };
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!applyCors(req, res)) return json(res, 403, { error: "Origin is not allowed." });
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }

    const url = new URL(req.url || "/", "http://localhost");

    if (req.method === "POST" && url.pathname === "/api/v1/activation/redeem") {
      if (!allowActivationAttempt(req)) return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
      const body = await readBody(req);
      const code = String(body?.code || "").replace(/[^a-f0-9]/gi, "").toUpperCase();
      if (!/^[A-F0-9]{32}$/.test(code)) return json(res, 400, { error: "Enter a valid activation code." });
      const now = new Date();
      const found = await activationDb(
        "app_activation_codes?select=id,expires_at,redeemed_at,revoked_at&code_hash=eq." + sha256(code) + "&limit=1"
      );
      const candidate = found[0];
      if (!candidate || candidate.redeemed_at || candidate.revoked_at ||
          (candidate.expires_at && Date.parse(candidate.expires_at) <= now.getTime())) {
        return json(res, 400, { error: "This activation code is invalid, expired, or already used." });
      }
      // Conditional update makes redemption single-use even when two requests race.
      const redeemed = await activationDb(
        "app_activation_codes?id=eq." + candidate.id + "&redeemed_at=is.null&revoked_at=is.null",
        { method: "PATCH", headers: { prefer: "return=representation" }, body: JSON.stringify({ redeemed_at: now.toISOString() }) }
      );
      if (!redeemed.length) return json(res, 409, { error: "This activation code has already been used." });
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(now.getTime() + ACTIVATION_SESSION_HOURS * 3600000).toISOString();
      await activationDb("app_activation_sessions", {
        method: "POST",
        headers: { prefer: "return=minimal" },
        body: JSON.stringify({ code_id: candidate.id, token_hash: sha256(token), expires_at: expiresAt })
      });
      return json(res, 200, { activated: true, token, expiresAt, sessionHours: ACTIVATION_SESSION_HOURS });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/activation/status") {
      const active = await validActivationSession(req);
      return json(res, 200, { active });
    }

    if (req.method === "POST" && url.pathname === "/api/v1/admin/activation-codes") {
      if (!ADMIN_ACTIVATION_TOKEN || !hasBearer(req, ADMIN_ACTIVATION_TOKEN)) {
        return json(res, 401, { error: "Administrator authorization required." });
      }
      const body = await readBody(req);
      const hours = body?.expiresInHours == null ? null : Number(body.expiresInHours);
      if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 8760)) {
        return json(res, 400, { error: "expiresInHours must be between 1 and 8760." });
      }
      const code = activationCode();
      const expiresAt = hours === null ? null : new Date(Date.now() + hours * 3600000).toISOString();
      const rows = await activationDb("app_activation_codes", {
        method: "POST",
        headers: { prefer: "return=representation" },
        body: JSON.stringify({ code_hash: sha256(code), code_hint: code.slice(-4), label: String(body?.label || "").slice(0, 80) || null, expires_at: expiresAt })
      });
      return json(res, 201, { code, codeId: rows[0]?.id || null, expiresAt, note: "Copy this code now. It cannot be retrieved again." });
    }

    const protectedPaths = new Set([
      "/api/v1/agents/report", "/api/v1/quality", "/api/v1/intelligence",
      "/api/v1/patterns", "/api/v1/analysis", "/api/v1/prediction/next", "/api/v1/rounds"
    ]);
    if (ACTIVATION_REQUIRED && req.method === "GET" && protectedPaths.has(url.pathname)) {
      if (!(await validActivationSession(req))) return json(res, 401, { error: "Activation required.", code: "ACTIVATION_REQUIRED" });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/time") {
      return json(res, 200, {
        serverTime: new Date().toISOString(),
        timezone: "Africa/Gaborone",
        timezoneLabel: "CAT",
        source: "collector-server"
      });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const storage = await checkStorage();
      return json(res, 200, {
        ok: true,
        service: "Gomez Aviator Intelligence Collector",
        storageMode,
        persistentStorage,
        storage,
        liveProviderConnected: false,
        note: "Service health does not mean an Aviator source is connected."
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/sources") {
      const records = await readAllRecords();
      return json(res, 200, { sources: sourceHealth(records), liveFeedVerified: false });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/agents/report") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      if (game && !["aviator", "high-flyer", "jetx"].includes(game)) {
        return json(res, 400, { error: "game must be aviator, high-flyer, or jetx." });
      }
      const records = await readAllRecords();
      return json(res, 200, {
        report: buildAgentReport(records, { game, source }),
        liveFeedVerified: false
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/quality") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      if (game && !["aviator", "high-flyer", "jetx"].includes(game)) {
        return json(res, 400, { error: "game must be aviator, high-flyer, or jetx." });
      }
      const records = await readAllRecords();
      return json(res, 200, {
        quality: assessDataQuality(records, { game, source }),
        liveFeedVerified: false
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/intelligence") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      if (game && !["aviator", "high-flyer", "jetx"].includes(game)) {
        return json(res, 400, { error: "game must be aviator, high-flyer, or jetx." });
      }
      const records = await readAllRecords();
      return json(res, 200, {
        intelligence: analyzeIntelligence(records, { game, source }),
        liveFeedVerified: false
      });
    }


    if (req.method === "GET" && url.pathname === "/api/v1/patterns") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      const recentParam = Number(url.searchParams.get("recentSize") || 20);
      const baselineParam = Number(url.searchParams.get("baselineSize") || 50);
      const transitionParam = Number(url.searchParams.get("minimumTransitionCount") || 5);
      if (game && !["aviator", "high-flyer", "jetx"].includes(game)) {
        return json(res, 400, { error: "game must be aviator, high-flyer, or jetx." });
      }
      const records = await readAllRecords();
      return json(res, 200, {
        patterns: analyzePatterns(records, {
          game,
          source,
          recentSize: Number.isInteger(recentParam) ? recentParam : 20,
          baselineSize: Number.isInteger(baselineParam) ? baselineParam : 50,
          minimumTransitionCount: Number.isInteger(transitionParam) ? transitionParam : 5
        }),
        liveFeedVerified: false
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/analysis") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      const limitParam = Number(url.searchParams.get("limit") || 500);
      const limit = Number.isInteger(limitParam) ? Math.min(Math.max(limitParam, 1), 500) : 500;
      if (game && !["aviator", "high-flyer", "jetx"].includes(game)) {
        return json(res, 400, { error: "game must be aviator, high-flyer, or jetx." });
      }
      const records = await readAllRecords();
      return json(res, 200, {
        analysis: analyzeRounds(records, { game, source, limit }),
        liveFeedVerified: false
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/prediction/next") {
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const source = (url.searchParams.get("source") || "gamedata365").trim().toLowerCase();
      if (game !== "aviator") return json(res, 400, { error: "Next-flight research currently supports Aviator only." });
      if (!persistentStorage) return json(res, 503, {
        status: "unavailable", reason: "PERSISTENT_STORAGE_REQUIRED",
        message: "The prediction ledger requires persistent Supabase storage."
      });
      const records = await readAllRecords();
      const filtered = records
        .filter((r) => r.game === game && (!source || r.source === source))
        .sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt));
      const asOfAt = new Date().toISOString();
      const estimate = buildNextFlightEstimate(filtered, { asOfAt, maxFreshnessSeconds: 120, minSample: 30, maxSample: 200 });
      if (estimate.status !== "estimate_available") {
        return json(res, 200, { prediction: estimate, saved: false });
      }
      const saved = await persistPrediction({
        game,
        source,
        as_of_at: estimate.asOfAt,
        display_timezone: "Africa/Gaborone",
        data_cutoff_round_id: estimate.dataCutoffRoundId,
        data_cutoff_ended_at: estimate.dataCutoffEndedAt,
        data_freshness_seconds: estimate.dataFreshnessSeconds,
        sample_size: estimate.sampleSize,
        model_version: estimate.modelVersion,
        prediction: estimate,
        status: "pending"
      });
      const storedEstimate = saved?.prediction && typeof saved.prediction === "object"
        ? { ...saved.prediction, id: saved.id, asOfAt: saved.as_of_at }
        : { ...estimate, id: saved?.id || null };
      return json(res, 200, {
        prediction: storedEstimate,
        saved: Boolean(saved),
        reusedExisting: Boolean(saved?.as_of_at && saved.as_of_at !== estimate.asOfAt),
        note: "This estimate targets the first subsequent round observed by the connected data source, which may not be the actual next game flight if intervening rounds were missed."
      });
    }

    if (req.method === "GET" && url.pathname === "/api/v1/rounds") {
      const limitParam = Number(url.searchParams.get("limit") || 100);
      const limit = Number.isInteger(limitParam) ? Math.min(Math.max(limitParam, 1), MAX_RETURNED_ROUNDS) : 100;
      const source = (url.searchParams.get("source") || "").trim().toLowerCase();
      const game = (url.searchParams.get("game") || "aviator").trim().toLowerCase();
      const records = await readAllRecords();
      const filtered = records
        .filter((r) => (!source || r.source === source) && (!game || r.game === game))
        .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))
        .slice(0, limit);
      return json(res, 200, {
        rounds: filtered,
        count: filtered.length,
        sourceFilter: source || null,
        gameFilter: game || null,
        liveFeedVerified: false
      });
    }

    if (req.method === "POST" && url.pathname === "/api/v1/manual-capture") {
      if (!timingSafeTokenMatch(req.headers["x-manual-capture-token"], MANUAL_CAPTURE_TOKEN)) {
        return json(res, 401, { error: "A valid manual-capture access token is required." });
      }
      if (!persistentStorage) return json(res, 503, {
        status: "unavailable",
        reason: "PERSISTENT_STORAGE_REQUIRED",
        message: "Manual observations require persistent Supabase storage."
      });
      const body = await readBody(req);
      const normalized = normalizeRound({
        roundId: "manual-" + randomUUID(),
        game: "aviator",
        multiplier: body?.multiplier,
        endedAt: new Date().toISOString()
      }, "manual-observation");
      if (normalized.error) return json(res, 400, { error: normalized.error });
      const round = normalized.record;
      const persisted = await persistUniqueRecords("manual-observation", [round]);
      const resolution = await resolvePendingPredictions(round);
      return json(res, 201, {
        source: "manual-observation",
        accepted: persisted.accepted,
        duplicates: persisted.duplicates,
        predictionsResolved: resolution.resolved,
        round: {
          roundId: round.roundId,
          multiplier: round.multiplier,
          endedAt: round.endedAt,
          receivedAt: round.receivedAt
        },
        note: "This is a manually observed result, not an automatically verified game feed."
      });
    }

    if (req.method === "POST" && url.pathname === "/api/v1/ingest") {
      if (!hasBearer(req, INGEST_TOKEN)) return json(res, 401, { error: "Valid ingest token required." });
      const body = await readBody(req);
      const source = String(body?.source ?? "").trim().toLowerCase();
      if (!ALLOWED_SOURCES.has(source)) {
        return json(res, 403, {
          error: "This source is not enabled for ingestion.",
          note: "Only enable a source after confirming the collection method is documented and authorized."
        });
      }
      if (!Array.isArray(body.rounds) || body.rounds.length < 1 || body.rounds.length > 500) {
        return json(res, 400, { error: "rounds must contain between 1 and 500 records." });
      }

      const normalized = [];
      const errors = [];
      body.rounds.forEach((input, index) => {
        const result = normalizeRound(input, source);
        if (result.error) errors.push({ index, error: result.error });
        else normalized.push(result.record);
      });
      if (errors.length) return json(res, 400, { error: "One or more records failed validation.", details: errors });

      const persisted = await persistUniqueRecords(source, normalized);
      const resolutionResults = [];
      for (const round of [...normalized].sort((a, b) => Date.parse(a.endedAt) - Date.parse(b.endedAt))) {
        resolutionResults.push(await resolvePendingPredictions(round));
      }
      let postCrashCycle = { status: "not-triggered" };
      const isSingleLiveAviatorEvent = body?.eventType === "live-completed-round" &&
        source === "gamedata365" && normalized.length === 1 &&
        normalized[0].game === "aviator" && body.rounds[0]?.backfilled === false;
      if (isSingleLiveAviatorEvent) {
        if (persisted.accepted !== 1) {
          postCrashCycle = { status: "skipped", reason: "DUPLICATE_OR_NOT_NEW" };
        } else {
          postCrashCycle = await runPostCrashPrediction(source, "aviator");
        }
      }
      return json(res, 201, {
        source,
        accepted: persisted.accepted,
        duplicates: persisted.duplicates,
        predictionsResolved: resolutionResults.reduce((sum, item) => sum + item.resolved, 0),
        rejected: 0,
        postCrashCycle,
        note: "The post-crash cycle runs only for a single newly accepted, non-backfilled Aviator event. Its five-second delay starts when the collector receives the event; source delivery latency is separate.",
        liveFeedVerified: false
      });
    }

    return json(res, 404, { error: "Not found." });
  } catch (error) {
    console.error("Request failed:", error.message);
    return json(res, error.statusCode || 500, {
      error: error.statusCode ? error.message : "Internal server error."
    });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Gomez Aviator Intelligence Collector listening on port ${PORT}`);
  if (!INGEST_TOKEN) {
    console.warn("WARNING: Set INGEST_API_TOKEN before enabling any ingestion source.");
  }
  if (ALLOWED_SOURCES.size === 0) {
    console.warn("No sources enabled. Ingestion is intentionally disabled until an authorized source is configured.");
  }
});
