// Pure functions for the weather-station viewer (no DOM, no Plotly), tested by
// Common/WebViewer/test/test_viewer_core.mjs.
//
// Time contract: logger timestamps are MST wall-clock strings "YYYY-MM-DD HH:MM:SS" with no
// zone. Internally a time is a number of ms on a "UTC-like" scale built with Date.UTC from those
// components, and it is formatted back with getUTC*. The browser's own time zone is never used,
// so a visitor in any zone sees the same MST times. Plotly gets the original strings, which it
// treats as zone-free.

export const HASH_VERSION = "1";
export const PRESETS = { "12h": 0.5, "24h": 1, "7d": 7, "30d": 30, wy: null };
export const DEFAULT_PRESET = "24h";
// Summary table: the period starts at this MST hour (null = rolling: the last `length` hours up to
// the latest record) and lasts this many hours (choices: SUMMARY_LENGTHS).
export const SUMMARY_LENGTHS = [12, 24];
export const DEFAULT_SUMMARY = { hour: null, length: 24 };
const DAY_MS = 86400000;
const HOUR_MS = 3600000;

/** "YYYY-MM-DD[ HH:MM[:SS]]" (MST) -> ms on the MST scale, or NaN. */
export function parseMst(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!m) return NaN;
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => (v === undefined ? 0 : Number(v)));
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return NaN; // e.g. 2026-02-30
  return ms;
}

const pad = (n) => String(n).padStart(2, "0");

/** ms on the MST scale -> "YYYY-MM-DD HH:MM:SS". */
export function formatMst(ms) {
  const t = new Date(ms);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ` +
    `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
}

/** ms on the MST scale -> "YYYY-MM-DD". */
export function formatDate(ms) {
  return formatMst(ms).slice(0, 10);
}

/** Month key "YYYY-MM" of an MST-scale time. */
export function monthKey(ms) {
  return formatMst(ms).slice(0, 7);
}

/** All month keys from the month of start to the month of end, inclusive. */
export function monthsInRange(startMs, endMs) {
  const out = [];
  const s = new Date(startMs);
  let y = s.getUTCFullYear();
  let m = s.getUTCMonth();
  const last = monthKey(endMs);
  for (;;) {
    const key = `${y}-${pad(m + 1)}`;
    if (key > last) break;
    out.push(key);
    m += 1;
    if (m === 12) { m = 0; y += 1; }
  }
  return out;
}

/** Month keys that cover [start, end] and exist in the station's index entry. */
export function neededMonths(available, startMs, endMs) {
  return monthsInRange(startMs, endMs).filter((k) => Object.prototype.hasOwnProperty.call(available, k));
}

/** Water year (1 Oct - 30 Sep) start, MST, for the water year containing ms. */
export function waterYearStart(ms) {
  const t = new Date(ms);
  const y = t.getUTCMonth() >= 9 ? t.getUTCFullYear() : t.getUTCFullYear() - 1;
  return Date.UTC(y, 9, 1);
}

/**
 * Preset range ending at the station's latest record (both ends inclusive). Without startHour
 * (null: rolling) it is exactly the preset length. With startHour (the summary's Start, 0-23), a
 * fixed-length preset starts at the latest startHour:00 at or before (latest record - length),
 * so it is at least the preset length. Water year unchanged.
 */
export function presetRange(preset, lastMs, startHour = null) {
  if (!(preset in PRESETS)) return null;
  if (preset === "wy") return { start: waterYearStart(lastMs), end: lastMs };
  let start = lastMs - PRESETS[preset] * DAY_MS;
  if (startHour !== null) {
    const snapped = Math.floor(start / DAY_MS) * DAY_MS + startHour * HOUR_MS;
    start = snapped > start ? snapped - DAY_MS : snapped;
  }
  return { start, end: lastMs };
}

/** Custom range from two "YYYY-MM-DD" dates: start 00:00:00 to end 23:59:59, MST. */
export function customRange(fromDate, toDate) {
  const start = parseMst(fromDate);
  const endDay = parseMst(toDate);
  if (Number.isNaN(start) || Number.isNaN(endDay) || fromDate.length !== 10 || toDate.length !== 10) {
    return null;
  }
  const end = endDay + DAY_MS - 1000;
  return start <= end ? { start, end } : null;
}

/** Restricted-dialect value -> number or null. Empty and non-numeric never become 0. */
export function toNumber(token) {
  if (token === undefined || token.trim() === "") return null;
  const v = Number(token);
  return Number.isFinite(v) ? v : null;
}

/**
 * Parse one month CSV (header "time,<trace ids>"; no quotes; numbers or empty).
 * Returns {columns, time: [string], ms: [number], values: {id: [number|null]}}.
 */
export function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l !== "");
  if (lines.length === 0) throw new Error("empty CSV");
  const header = lines[0].split(",");
  if (header[0] !== "time") throw new Error("CSV header must start with time");
  const columns = header.slice(1);
  const out = { columns, time: [], ms: [], values: {} };
  for (const c of columns) out.values[c] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const f = lines[i].split(",");
    const ms = parseMst(f[0]);
    if (Number.isNaN(ms) || f.length !== header.length) continue;
    out.time.push(f[0]);
    out.ms.push(ms);
    columns.forEach((c, j) => out.values[c].push(toNumber(f[j + 1])));
  }
  return out;
}

/**
 * Concatenate parsed months (in time order) and keep rows within [start, end].
 * Columns are the union; a column missing from one month is null there.
 */
export function mergeRange(parts, startMs, endMs) {
  const columns = [];
  for (const p of parts) for (const c of p.columns) if (!columns.includes(c)) columns.push(c);
  const out = { columns, time: [], ms: [], values: {} };
  for (const c of columns) out.values[c] = [];
  for (const p of parts) {
    for (let i = 0; i < p.ms.length; i += 1) {
      if (p.ms[i] < startMs || p.ms[i] > endMs) continue;
      out.time.push(p.time[i]);
      out.ms.push(p.ms[i]);
      for (const c of columns) out.values[c].push(p.values[c] ? p.values[c][i] : null);
    }
  }
  return out;
}

/**
 * Insert one all-null row after every step longer than the record interval, so lines break
 * where records are missing (a NAN value is already null; this covers absent rows and months).
 * Returns {data, gaps} with gaps = number of breaks inserted.
 */
export function insertGaps(data, intervalMs) {
  const out = { columns: data.columns, time: [], ms: [], values: {} };
  for (const c of data.columns) out.values[c] = [];
  let gaps = 0;
  for (let i = 0; i < data.ms.length; i += 1) {
    if (i > 0 && data.ms[i] - data.ms[i - 1] > intervalMs) {
      const t = data.ms[i - 1] + intervalMs;
      out.time.push(formatMst(t));
      out.ms.push(t);
      for (const c of data.columns) out.values[c].push(null);
      gaps += 1;
    }
    out.time.push(data.time[i]);
    out.ms.push(data.ms[i]);
    for (const c of data.columns) out.values[c].push(data.values[c][i]);
  }
  return { data: out, gaps };
}

// Viewer-only panels (not in the catalog): direction arrows placed at, sized and coloured by one
// wind speed trace (`combined` = that trace id). Added after "Wind direction" when the catalog has
// both wind panels; off by default.
export const COMBINED_WIND = [
  { id: "wind", label: "Wind speed and direction", combined: "wind_speed" },
  { id: "gust", label: "Wind gust and direction", combined: "wind_gust" },
];

/** Catalog panels plus the combined wind panels (each holds a copy of its wind_speed-panel trace). */
export function withCombinedWind(panels) {
  const speed = panels.find((p) => p.id === "wind_speed");
  const dirAt = panels.findIndex((p) => p.id === "wind_dir");
  if (!speed || dirAt < 0 || panels.some((p) => COMBINED_WIND.some((c) => c.id === p.id))) return panels;
  const added = COMBINED_WIND
    .map((c) => ({ ...speed, ...c, default: false,
      traces: speed.traces.filter((t) => t.id === c.combined).map((t) => ({ ...t })) }))
    .filter((p) => p.traces.length);
  return [...panels.slice(0, dirAt + 1), ...added, ...panels.slice(dirAt + 1)];
}

/** Panels with at least one trace measured at the station. */
export function availablePanels(index, stationId) {
  const st = index.stations.find((s) => s.id === stationId);
  if (!st) return [];
  return index.panels.filter((p) => p.traces.some((t) => st.traces.includes(t.id)));
}

export function defaultPanels(index, stationId) {
  return availablePanels(index, stationId).filter((p) => p.default).map((p) => p.id);
}

export const UNITS = ["metric", "us"];
export const DEFAULT_UNITS = "us";

/** A station's default units: its catalog "default_units" if valid, else DEFAULT_UNITS. */
export function stationUnits(index, stationId) {
  const u = index.stations.find((s) => s.id === stationId)?.default_units;
  return UNITS.includes(u) ? u : DEFAULT_UNITS;
}

/** Initial state when the URL has no (valid) hash. unitsPicked: the visitor chose units
 * (radio or u= in the link); otherwise units follow the selected station's default. */
export function defaultState(index) {
  const station = index.stations[0].id;
  return { station, panels: defaultPanels(index, station), preset: DEFAULT_PRESET, from: null, to: null,
    units: stationUnits(index, station), unitsPicked: false,
    sumHour: DEFAULT_SUMMARY.hour, sumLength: DEFAULT_SUMMARY.length };
}

/** Keep the panels still available after a station change; fall back to that station's defaults. */
export function panelsForStation(index, stationId, wanted) {
  const ok = availablePanels(index, stationId).map((p) => p.id);
  const kept = wanted.filter((id) => ok.includes(id));
  return kept.length ? kept : defaultPanels(index, stationId);
}

export function encodeHash(state) {
  const parts = [`v=${HASH_VERSION}`, `s=${encodeURIComponent(state.station)}`,
    `p=${state.panels.map(encodeURIComponent).join(",")}`];
  if (state.preset) parts.push(`r=${state.preset}`);
  else parts.push(`from=${state.from}`, `to=${state.to}`);
  if (state.unitsPicked) parts.push(`u=${state.units}`);
  if (state.sumHour !== DEFAULT_SUMMARY.hour) parts.push(`sh=${state.sumHour}`);
  if (state.sumLength !== DEFAULT_SUMMARY.length) parts.push(`sl=${state.sumLength}`);
  return "#" + parts.join("&");
}

/** Hash -> validated state; unknown or unavailable values fall back to defaults. */
export function decodeHash(hash, index) {
  const state = defaultState(index);
  const q = new URLSearchParams((hash || "").replace(/^#/, ""));
  if (q.get("v") !== HASH_VERSION) return state;
  const sid = q.get("s");
  if (sid && index.stations.some((s) => s.id === sid)) state.station = sid;
  if (UNITS.includes(q.get("u"))) {
    state.units = q.get("u");
    state.unitsPicked = true;
  } else {
    state.units = stationUnits(index, state.station);
  }
  const wanted = (q.get("p") || "").split(",").filter(Boolean);
  state.panels = panelsForStation(index, state.station, wanted);
  const r = q.get("r");
  const from = q.get("from");
  const to = q.get("to");
  if (r && r in PRESETS) {
    state.preset = r;
  } else if (from && to && customRange(from, to)) {
    state.preset = null;
    state.from = from;
    state.to = to;
  }
  const sh = q.get("sh");
  if (/^\d{1,2}$/.test(sh || "") && Number(sh) <= 23) state.sumHour = Number(sh);
  const sl = Number(q.get("sl"));
  if (SUMMARY_LENGTHS.includes(sl)) state.sumLength = sl;
  return state;
}

/** "N min/h/d ago" for an MST-scale time, given the real UTC now (ms) and the UTC offset. */
export function ageText(lastMs, nowUtcMs, utcOffsetHours) {
  const lastUtc = lastMs - utcOffsetHours * 3600000;
  const minutes = Math.max(0, Math.round((nowUtcMs - lastUtc) / 60000));
  if (minutes < 120) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

/** Wall-clock time in `timeZone` at a real UTC instant, as ms on a UTC-like scale. */
function zoneClock(utcMs, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = {};
  for (const part of fmt.formatToParts(new Date(utcMs))) p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}

/** Real UTC instant of a wall-clock time (UTC-like ms) in `timeZone`. */
function zoneToUtc(clockMs, timeZone) {
  let utc = clockMs;
  for (let i = 0; i < 2; i += 1) utc = clockMs - (zoneClock(utc, timeZone) - utc);
  return utc;
}

const hm = (text) => { const [h, m] = text.split(":").map(Number); return h * 60 + m; };

/**
 * Real UTC time of the newest scheduled webcam capture that should be published by now.
 * sched: index.webcam_schedule {timezone, first, last, every_minutes, publish_lag_minutes}.
 * Captures run first..last every every_minutes on the local clock; overnight that is the
 * previous day's last capture.
 */
export function expectedCaptureUtc(nowUtcMs, sched) {
  const clock = zoneClock(nowUtcMs - sched.publish_lag_minutes * 60000, sched.timezone);
  const day = Math.floor(clock / DAY_MS) * DAY_MS;
  const minute = Math.floor((clock - day) / 60000);
  const first = hm(sched.first);
  const last = hm(sched.last);
  if (minute < first) return zoneToUtc(day - DAY_MS + last * 60000, sched.timezone);
  const slot = Math.min(last, first + Math.floor((minute - first) / sched.every_minutes) * sched.every_minutes);
  return zoneToUtc(day + slot * 60000, sched.timezone);
}

/**
 * Display data for a station's webcams (empty list if none): image URL with a version query
 * so a new image is never served from cache, caption, and whether the image is older than the
 * schedule says it should be.
 */
export function webcamViews(station, nowUtcMs, index) {
  const tz = index.timezone.split(" ")[0];
  const sched = index.webcam_schedule;
  const expected = sched ? expectedCaptureUtc(nowUtcMs, sched) : null;
  return (station.webcams || []).map((c) => {
    const capMst = parseMst(c.captured);
    const capUtc = capMst - index.utc_offset_hours * 3600000;
    const stale = expected !== null && capUtc < expected - sched.grace_minutes * 60000;
    return {
      id: c.id,
      label: c.label,
      src: `${c.path}?v=${c.version}`,
      width: c.width,
      height: c.height,
      caption: `${c.label} · ${formatMst(capMst).slice(0, 16)} ${tz} (${ageText(capMst, nowUtcMs, index.utc_offset_hours)})`,
      stale,
      staleText: stale
        ? `Not updated: a newer image was expected by ${formatMst(expected + index.utc_offset_hours * 3600000).slice(11, 16)} ${tz}.`
        : "",
    };
  });
}

const PRESET_LABELS = { "12h": "12 hours", "24h": "24 hours", "7d": "7 days", "30d": "30 days", wy: "Water year" };

/**
 * Text for the time range shown above the plots, e.g.
 * "7 days from 2026-11-11 07:00 to 2026-11-18 19:15 MST" (the start is snapped to the Start hour,
 * if one is chosen).
 * state: {preset, from, to}; range: {start, end} on the MST scale; timezone: index.timezone.
 */
export function rangeText(state, range, timezone) {
  const tz = timezone.split(" ")[0];
  if (!state.preset) return `${state.from} to ${state.to} ${tz}`;
  const end = `${formatMst(range.end).slice(0, 16)} ${tz}`;
  if (state.preset === "wy") return `Water year from ${formatDate(range.start)} to ${end}`;
  return `${PRESET_LABELS[state.preset]} from ${formatMst(range.start).slice(0, 16)} to ${end}`;
}

/**
 * Summary period on the MST scale. Rolling (startHour null): the `lengthH` hours ending at the
 * station's last record (never open). Otherwise it starts at the latest `startHour`:00 strictly
 * before the last record and lasts `lengthH` hours, cut at the last record (open = still running).
 * Records count if start < time <= end (the record stamped at the start is in the previous period).
 */
export function summaryWindow(lastMs, startHour, lengthH) {
  if (startHour === null) return { start: lastMs - lengthH * HOUR_MS, end: lastMs, open: false };
  let start = Math.floor(lastMs / DAY_MS) * DAY_MS + startHour * HOUR_MS;
  if (start >= lastMs) start -= DAY_MS;
  const full = start + lengthH * HOUR_MS;
  return { start, end: Math.min(full, lastMs), open: full > lastMs };
}

const CARDINALS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

/** Degrees (direction the wind comes from) -> 16-point name; null stays null. */
export function cardinal(deg) {
  if (deg === null || deg === undefined || !Number.isFinite(deg)) return null;
  return CARDINALS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

/** "WSW 247°", or "–" without a direction. */
export function dirText(deg) {
  const c = cardinal(deg);
  return c === null ? "–" : `${c} ${Math.round((((deg % 360) + 360) % 360)) % 360}°`;
}

/**
 * Speed-weighted vector mean of directions (degrees, 0-360), from pairs where both are present;
 * null if there are none or the vectors cancel (calm).
 */
export function vectorMeanDir(speeds, dirs) {
  let u = 0;
  let v = 0;
  let n = 0;
  speeds.forEach((s, i) => {
    const d = dirs[i];
    if (s === null || d === null || s === undefined || d === undefined) return;
    u += s * Math.sin((d * Math.PI) / 180);
    v += s * Math.cos((d * Math.PI) / 180);
    n += 1;
  });
  if (!n || Math.hypot(u, v) < 1e-9) return null;
  return ((Math.atan2(u, v) * 180) / Math.PI + 360) % 360;
}

/**
 * Air temperature and wind statistics over a summary window, in catalog (metric) units.
 * data: mergeRange output; win: summaryWindow output; intervalMs: record interval.
 * Max/min temperature come from the 15-min max/min traces. The gust direction is the vector-average
 * direction of the record that holds the max gust (no logger records the gust's own direction).
 * Empty values are skipped. n = records present, expected = records the window should hold.
 */
export function summarize(data, win, intervalMs) {
  const rows = [];
  data.ms.forEach((t, i) => { if (t > win.start && t <= win.end) rows.push(i); });
  const col = (id) => (data.values[id] ? rows.map((i) => data.values[id][i]) : rows.map(() => null));
  const extreme = (id, better) => {
    const vals = col(id);
    let best = null;
    vals.forEach((v, k) => { if (v !== null && (best === null || better(v, vals[best]))) best = k; });
    return best === null ? { value: null, time: null, row: null } : { value: vals[best], time: data.ms[rows[best]], row: best };
  };
  const tmax = extreme("air_temp_max", (a, b) => a > b);
  const tmin = extreme("air_temp_min", (a, b) => a < b);
  const speed = col("wind_speed");
  const dir = col("wind_dir");
  const valid = speed.filter((v) => v !== null);
  const gust = extreme("wind_gust", (a, b) => a > b);
  return {
    temp: { max: tmax.value, maxTime: tmax.time, min: tmin.value, minTime: tmin.time },
    wind: {
      mean: valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null,
      meanDir: vectorMeanDir(speed, dir),
      gust: gust.value, gustTime: gust.time, gustDir: gust.row === null ? null : dir[gust.row],
    },
    n: rows.length,
    expected: Math.round((win.end - win.start) / intervalMs),
  };
}

/** Display value in the chosen units, one decimal, e.g. "-3.4 °F"; "–" for null. */
function showValue(v, unit, units) {
  if (v === null) return "–";
  const conv = units === "us" ? US_UNITS[unit] : undefined;
  return `${(conv ? convertValue(v, conv) : v).toFixed(1)} ${conv ? conv.unit : unit}`;
}

/** "MM-DD HH:MM" of an MST-scale time. */
const shortTime = (ms) => formatMst(ms).slice(5, 16);

/**
 * Table rows for the summary: [{label, value, detail}], only for what the station measures.
 * summary: summarize() output; stationTraces: station's trace ids; units: "metric" | "us".
 */
export function summaryRows(summary, stationTraces, units) {
  const has = (id) => stationTraces.includes(id);
  const at = (t) => (t === null ? "" : `at ${shortTime(t)}`);
  const out = [];
  if (has("air_temp_max")) {
    out.push({ label: "Air temperature, max", value: showValue(summary.temp.max, "°C", units), detail: at(summary.temp.maxTime) });
  }
  if (has("air_temp_min")) {
    out.push({ label: "Air temperature, min", value: showValue(summary.temp.min, "°C", units), detail: at(summary.temp.minTime) });
  }
  if (has("wind_speed")) {
    out.push({ label: "Wind speed, mean", value: showValue(summary.wind.mean, "m/s", units),
      detail: has("wind_dir") && summary.wind.meanDir !== null ? `from ${dirText(summary.wind.meanDir)}` : "" });
  }
  if (has("wind_gust")) {
    const parts = [at(summary.wind.gustTime)];
    if (has("wind_dir") && summary.wind.gustDir !== null) parts.push(`from ${dirText(summary.wind.gustDir)} (15-min avg dir.)`);
    out.push({ label: "Wind gust, max", value: showValue(summary.wind.gust, "m/s", units),
      detail: parts.filter(Boolean).join(", ") });
  }
  out.push({ label: "Records", value: `${summary.n} of ${summary.expected}`, detail: "15-min records in the period" });
  return out;
}

/** "2026-12-11 07:00 to 2026-12-12 07:00 MST", with " (so far)" while the period is open. */
export function summaryText(win, timezone) {
  const tz = timezone.split(" ")[0];
  return `${formatMst(win.start).slice(0, 16)} to ${formatMst(win.end).slice(0, 16)} ${tz}${win.open ? " (so far)" : ""}`;
}

/**
 * Run an async draw for request `token` and call `commit` only if the draw succeeded and the
 * token is still the newest; call `fail(err)` only if it failed and is still the newest.
 * Keeps the site title (set in commit) in step with what is actually drawn.
 */
export async function commitDraw(guard, token, draw, commit, fail) {
  try {
    await draw();
  } catch (err) {
    if (guard.isCurrent(token)) fail(err);
    return false;
  }
  if (!guard.isCurrent(token)) return false;
  commit();
  return true;
}

/** Hands out request tokens; only the newest token is current (drops stale responses). */
export function latestGuard() {
  let current = 0;
  return { next: () => (current += 1), isCurrent: (t) => t === current };
}

// Layout in pixels, so panels keep their size for any number of panels. Each panel's title and
// colour key (an annotation, which stays left-aligned at phone width, unlike Plotly legends)
// sit in the space above it; the first one in the top margin.
export const PANEL_PX = 220;
export const GAP_PX = 70;
const MARGIN_B_PX = 40;
// Colour cycle for the dark page, restarted in each panel so e.g. avg/max/min look the same everywhere.
export const COLORS = ["#7dd3f0", "#ffb86b", "#8ee6a0", "#ff8a8a", "#c4a7f5", "#d9b38c",
  "#f5a3d6", "#b8c2cc", "#e3e36a", "#5fe0d0"];
// Plot colours and font; the same values as the page tokens in style.css.
export const THEME = {
  font: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  ink: "#f1f5f9", quiet: "#a3b3c7", grid: "#2a3850", axis: "#5d7391", raised: "#1a2538",
  accent: "#7dd3f0", clear: "rgba(0,0,0,0)",
};
const GLYPH = { line: "━", markers: "●", bar: "■" };
const ARROW_GLYPH = "➤";
// Arrows in the combined wind panels (shaft + head, drawn as Plotly annotation arrows, so length
// and angle are in screen pixels and survive zoom and resize). Length follows the speed on a fixed
// scale (the same length means the same speed in every view): ARROW_MIN_PX + ARROW_PX_PER_MS *
// speed (m/s), capped at ARROW_MAX_PX. Colour runs along ARROW_COLORSCALE from 0 to the panel's
// y-axis top, so it matches the axis and colour bar. ARROW_WIDTH_PX: shaft width.
// Spacing: the shortest of ARROW_STEPS_H (hours) that keeps at most MAX_ARROWS.
// The head is ~7 px long, so ARROW_MIN_PX leaves a visible shaft even in calm air.
export const ARROW_MIN_PX = 14;
export const ARROW_PX_PER_MS = 3;
export const ARROW_MAX_PX = 50;
export const ARROW_WIDTH_PX = 2;
export const ARROW_COLORSCALE = [[0, "#7dd3f0"], [0.33, "#8ee6a0"], [0.6, "#e3e36a"], [0.8, "#ffb86b"], [1, "#ff8a8a"]];
export const ARROW_STEPS_H = [1, 3, 6, 12, 24, 48, 96, 168];
export const MAX_ARROWS = 48;
const COLORBAR_MARGIN_PX = 70; // right margin when a colour bar is drawn
// Wind-arrow panels: y axis top = station's highest published value (index.json "max") x (1 + this).
export const AXIS_BUFFER = 0.1;

/** Arrow length in px for a speed in m/s. */
export function arrowSize(speedMs) {
  return Math.min(ARROW_MAX_PX, ARROW_MIN_PX + ARROW_PX_PER_MS * Math.max(0, speedMs));
}

/** Tick step of 1, 2, 2.5 or 5 x 10^k giving about `target` intervals from 0 to max. */
export function niceStep(max, target = 5) {
  const raw = max / target;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
}

/** Colour of ARROW_COLORSCALE at speed / cmax (same units), linear between stops, clamped: "rgb(r,g,b)". */
export function arrowColor(speed, cmax) {
  const f = Math.min(1, Math.max(0, speed / cmax));
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  let k = 1;
  while (k < ARROW_COLORSCALE.length - 1 && f > ARROW_COLORSCALE[k][0]) k += 1;
  const [f0, c0] = ARROW_COLORSCALE[k - 1];
  const [f1, c1] = ARROW_COLORSCALE[k];
  const w = (f - f0) / (f1 - f0);
  const [a, b] = [rgb(c0), rgb(c1)];
  return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * w)).join(",")})`;
}

/**
 * Annotation arrow centred on (x, y) of `yref`, pointing downwind: direction (where the wind comes
 * from, compass degrees) + 180°. Head offset from the centre: xshift/yshift (px, y up); tail
 * offset from the head: ax/ay (px, y down), so the arrow is `lengthPx` long.
 */
export function windArrow(x, y, yref, dirDeg, lengthPx, color) {
  const t = (((dirDeg + 180) % 360) * Math.PI) / 180;
  const dx = lengthPx * Math.sin(t); // screen right
  const dy = lengthPx * Math.cos(t); // screen up
  return { x, y, xref: "x", yref, text: "", showarrow: true, arrowhead: 2, arrowsize: 1,
    arrowwidth: ARROW_WIDTH_PX, arrowcolor: color, standoff: 0, startstandoff: 0,
    xshift: dx / 2, yshift: dy / 2, ax: -dx, ay: dy };
}

/** Arrow spacing in hours for a plotted span in ms. */
export function arrowStepHours(spanMs) {
  return ARROW_STEPS_H.find((h) => spanMs / (h * HOUR_MS) <= MAX_ARROWS) ?? ARROW_STEPS_H[ARROW_STEPS_H.length - 1];
}

// US display units, keyed by the catalog's metric unit (units not listed stay as they are:
// %, °, W/m², V). decimals: hover precision only.
export const US_UNITS = {
  "°C": { unit: "°F", scale: 9 / 5, offset: 32, decimals: 1 },
  "m": { unit: "in", scale: 39.37007874, offset: 0, decimals: 1 }, // snow depth
  "mm": { unit: "in", scale: 1 / 25.4, offset: 0, decimals: 3 }, // SWE, precipitation (0.1 mm = 0.004 in)
  "hPa": { unit: "inHg", scale: 1 / 33.8638866667, offset: 0, decimals: 2 }, // 1 inHg (0 °C) = 33.8638866667 hPa
  "m/s": { unit: "mph", scale: 2.2369362921, offset: 0, decimals: 1 },
};

/** Metric value -> US value with a US_UNITS entry; null stays null. */
export function convertValue(v, conv) {
  return v === null ? null : v * conv.scale + conv.offset;
}

/**
 * Plotly traces and layout: one stacked y-axis per panel, one shared time axis.
 * panels: index panel objects in display order; data: mergeRange/insertGaps output;
 * stationMax: the station's index.json "max" ({trace id: metric value}) or null.
 */
export function buildFigure(panels, data, stationTraces, units = "metric", stationMax = null) {
  const traces = [];
  const arrows = []; // wind arrow annotations, appended after the panel headers
  const n = panels.length;
  const plotPx = n * PANEL_PX + (n - 1) * GAP_PX;
  const layout = {
    height: GAP_PX + plotPx + MARGIN_B_PX,
    margin: { l: 60, r: 16, t: GAP_PX, b: MARGIN_B_PX },
    hovermode: "x unified",
    showlegend: false,
    paper_bgcolor: THEME.clear,
    plot_bgcolor: THEME.clear,
    font: { family: THEME.font, color: THEME.quiet, size: 12 },
    hoverlabel: { bgcolor: THEME.raised, bordercolor: THEME.axis, font: { family: THEME.font, color: THEME.ink } },
    modebar: { bgcolor: THEME.clear, color: THEME.quiet, activecolor: THEME.accent },
    xaxis: { type: "date", anchor: n > 1 ? `y${n}` : "y", gridcolor: THEME.grid, linecolor: THEME.axis,
      spikecolor: THEME.quiet },
    annotations: [],
  };
  panels.forEach((panel, i) => {
    const axis = i === 0 ? "y" : `y${i + 1}`;
    const conv = units === "us" ? US_UNITS[panel.unit] : undefined;
    const unit = conv ? conv.unit : panel.unit;
    const top = 1 - (i * (PANEL_PX + GAP_PX)) / plotPx;
    const domain = [Math.max(0, top - PANEL_PX / plotPx), top];
    const keys = [];
    if (panel.combined) {
      // Arrows only: centred at (time, speed) of the panel's speed trace (vector-average speed or
      // gust), pointing where the wind blows toward; length and colour also show that speed.
      // Records on every step-th hour (MST). The arrows are annotations; an invisible marker per
      // arrow carries the hover text and the colour bar. Gust direction = that record's 15-min
      // vector-average direction (no logger records the gust's own direction).
      const yax = { domain, title: { text: unit }, gridcolor: THEME.grid, zerolinecolor: THEME.axis,
        linecolor: THEME.axis };
      layout[i === 0 ? "yaxis" : `yaxis${i + 1}`] = yax;
      const gust = panel.combined === "wind_gust";
      const dir = stationTraces.includes("wind_dir") ? data.values.wind_dir : null;
      const spd = stationTraces.includes(panel.combined) ? data.values[panel.combined] : null;
      if (dir && spd) {
        const n = data.ms.length;
        const step = arrowStepHours(n ? data.ms[n - 1] - data.ms[0] : 0);
        const idx = data.ms.map((t, k) => k)
          .filter((k) => data.ms[k] % (step * HOUR_MS) === 0 && dir[k] !== null && spd[k] !== null);
        const show = (v) => (conv ? convertValue(v, conv) : v);
        // y range from 0 to the station's highest published value of this trace + AXIS_BUFFER
        // (index.json "max", which only grows: fixed through a season, raised by new highs), or
        // the highest arrow if that is higher or there is no max; padded by half the longest
        // arrow (in px) on both sides so arrows at calm and at the top stay inside the panel.
        // The colour scale runs over the same 0..yMax, and the colour bar is drawn beside exactly
        // that stretch of the axis with the same ticks, so heights and colours read alike.
        const fixedMs = stationMax && Number.isFinite(stationMax[panel.combined])
          ? stationMax[panel.combined] * (1 + AXIS_BUFFER) : 0;
        const yMaxMs = Math.max(fixedMs, ...idx.map((k) => spd[k])) || 1;
        const yMax = show(yMaxMs);
        const halfPx = ARROW_MAX_PX / 2 + 4;
        const perPx = yMax / (PANEL_PX - 2 * halfPx);
        const dtick = niceStep(yMax);
        yax.range = [-halfPx * perPx, yMax + halfPx * perPx];
        Object.assign(yax, { tick0: 0, dtick });
        traces.push({ name: gust ? "gust" : "wind", type: "scatter", mode: "markers", xaxis: "x", yaxis: axis,
          x: idx.map((k) => data.time[k]), y: idx.map((k) => show(spd[k])),
          customdata: idx.map((k) => `${show(spd[k]).toFixed(1)} ${unit} from ${dirText(dir[k])}${gust ? " (15-min avg dir.)" : ""}`),
          hovertemplate: "%{customdata}",
          marker: { size: 10, opacity: 0,
            color: idx.map((k) => show(spd[k])), cmin: 0, cmax: yMax,
            colorscale: ARROW_COLORSCALE, showscale: true,
            colorbar: { title: { text: unit, side: "right" }, x: 1, xanchor: "left", xpad: 8,
              y: top - halfPx / plotPx, yanchor: "top", len: (PANEL_PX - 2 * halfPx) / plotPx,
              lenmode: "fraction", ypad: 0, thickness: 10, outlinewidth: 0, tick0: 0, dtick,
              tickfont: { color: THEME.quiet } } } });
        for (const k of idx) {
          arrows.push(windArrow(data.time[k], show(spd[k]), axis, dir[k], arrowSize(spd[k]), arrowColor(spd[k], yMaxMs)));
        }
        layout.margin.r = COLORBAR_MARGIN_PX;
        const every = step === 1 ? "hourly" : step < 24 ? `every ${step} h` : `every ${step / 24} d`;
        keys.push(`<span style="color:${THEME.ink}">${ARROW_GLYPH} points downwind; height, length and colour: ` +
          `${gust ? "15-min max gust; direction: 15-min mean" : "mean speed"} (${every})</span>`);
      }
    } else {
      layout[i === 0 ? "yaxis" : `yaxis${i + 1}`] = {
        domain,
        title: { text: unit },
        gridcolor: THEME.grid, zerolinecolor: THEME.axis, linecolor: THEME.axis,
        ...(panel.id === "wind_dir" ? { range: [0, 360], tickvals: [0, 90, 180, 270, 360] } : {}),
      };
    }
    for (const t of panel.combined ? [] : panel.traces) {
      if (!stationTraces.includes(t.id) || !data.values[t.id]) continue;
      const color = COLORS[keys.length % COLORS.length];
      keys.push(`<span style="color:${color}">${GLYPH[t.mode] || GLYPH.line} ${t.label}</span>`);
      const base = { name: t.label, x: data.time, yaxis: axis, xaxis: "x",
        y: conv ? data.values[t.id].map((v) => convertValue(v, conv)) : data.values[t.id],
        // US values are not rounded; only the hover text is (the trace name stays in it)
        ...(conv ? { hovertemplate: `%{y:.${conv.decimals}f} ${conv.unit}` } : {}) };
      if (t.mode === "bar") traces.push({ ...base, type: "bar", marker: { color } });
      else if (t.mode === "markers") traces.push({ ...base, type: "scatter", mode: "markers", marker: { size: 4, color } });
      // small markers keep isolated records (between two gaps) visible
      else traces.push({ ...base, type: "scatter", mode: "lines+markers", line: { color }, marker: { size: 3, color }, connectgaps: false });
    }
    layout.annotations.push({
      text: `<b>${panel.label}</b> (${unit})<br>${keys.join("   ")}`,
      xref: "paper", yref: "paper", x: 0, y: top, xanchor: "left", yanchor: "bottom",
      align: "left", showarrow: false, font: { size: 11, color: THEME.ink },
    });
  });
  layout.annotations.push(...arrows);
  return { traces, layout };
}
