'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const TZ = 'America/New_York';
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private browsing */ } }
};
const PHONE = !!window.SNOW; // set by sources.js in the phone version, which has no server
let data = null, offline = false, selected = store.get('resort', 'sugarbush'), view = '48h';
let limits = store.get('limits', { forecast: 6, reported: 4 });

// Only touch the page when something changed, so open panels and scrolling survive updates.
const last = {};
function put(id, html) { if (last[id] !== html) { $(id).innerHTML = html; last[id] = html; } }

/* ---------- formatting ---------- */
const inches = n => n == null ? '–' : n > 0 && n < 0.1 ? 'trace' : (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10) + '"';
const whole = n => n > 0 && n < 0.5 ? '<1' : String(Math.round(n));
const range = (a, b) => whole(a) === whole(b) ? whole(a) + '"' : `${whole(a)}–${whole(b)}"`;
const clock = iso => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: TZ });
const stamp = iso => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: TZ });
function ago(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} hr ago` : `${Math.round(m / 1440)} days ago`;
}
// Forecast hours are Vermont wall-clock strings such as 2026-12-28T09:00. Treat them as UTC for arithmetic.
const wall = s => new Date((s.length === 10 ? s + 'T00:00' : s.slice(0, 16)) + 'Z');
const wallStr = d => d.toISOString().slice(0, 16);
const plusHours = (s, h) => wallStr(new Date(wall(s).getTime() + h * 36e5));
const part = (s, o) => wall(s).toLocaleString('en-US', { timeZone: 'UTC', ...o });
const today = () => data.now.slice(0, 10);
const thisHour = () => data.now.slice(0, 13) + ':00';
const dayName = s => s.slice(0, 10) === today() ? 'Today' : part(s, { weekday: 'short' });
const hourName = s => part(s, { hour: 'numeric' });
const when = s => `${dayName(s)} ${hourName(s)}`;

/* ---------- forecast math ---------- */
const src = k => data.sources[k] || {};
const got = (k, id) => src(k).data ? src(k).data[id] : null;
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

// Total snow from each model between two hours. A model that doesn't cover the whole span is left out.
function totals(id, from, to) {
  const m = got('models', id); if (!m) return [];
  const idx = m.time.map((t, i) => t >= from && t < to ? i : -1).filter(i => i >= 0);
  if (!idx.length) return [];
  return data.models.map(x => {
    const v = idx.map(i => (m.snow[x.id] || [])[i]);
    return v.some(n => n == null) ? null : { name: x.name, id: x.id, total: v.reduce((a, b) => a + b, 0) };
  }).filter(Boolean);
}
function span(id, from, to) {
  const list = totals(id, from, to), v = list.map(x => x.total);
  return { list, avg: mean(v), min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null };
}
const days = () => { const m = got('models', 'sugarbush'); return m ? [...new Set(m.time.map(t => t.slice(0, 10)))].filter(d => d >= today()) : []; };
const daySpan = (id, d) => span(id, d + 'T00:00', plusHours(d, 24));
const next48 = id => span(id, thisHour(), plusHours(thisHour(), 48));

// The next stretch of snow totaling at least 1", allowing lulls of up to 9 hours.
function findStorm(id) {
  const m = got('models', id); if (!m) return null;
  const hours = m.time.map((t, i) => ({ t, v: mean(data.models.map(x => (m.snow[x.id] || [])[i]).filter(n => n != null)) || 0 })).filter(h => h.t >= thisHour());
  const runs = []; let run = null, dry = 0;
  for (const h of hours) {
    if (h.v >= 0.02) { if (!run) runs.push(run = []); run.push(h); dry = 0; }
    else if (run) { if (++dry > 9) run = null; }
  }
  for (const r of runs) {
    const from = r[0].t, to = plusHours(r[r.length - 1].t, 1), s = span(id, from, to);
    if (s.avg == null || s.avg < 1) continue;
    let peak = null;
    for (let t = from; t < to; t = plusHours(t, 6)) { const p = span(id, t, plusHours(t, 6)); if (p.avg != null && (!peak || p.avg > peak.avg)) peak = { from: t, to: plusHours(t, 6), avg: p.avg }; }
    return { from, to, peak, ...s };
  }
  return null;
}
// Snow already down from the storm in progress: walk back from now until there is a lull of over 9 hours.
function fallen(id, s = findStorm(id)) {
  const m = got('models', id); if (!m) return null;
  const now = thisHour(), snowing = m.time.map((t, i) => ({ t, v: mean(data.models.map(x => (m.snow[x.id] || [])[i]).filter(n => n != null)) || 0 }));
  let start = null, dry = s && s.from > now ? (wall(s.from) - wall(now)) / 36e5 : 0;
  if (dry > 9) return null;
  for (const h of snowing.filter(h => h.t < now).reverse()) { if (h.v >= 0.02) { start = h.t; dry = 0; } else if (++dry > 9) break; }
  const active = s && s.from <= now;
  if (!start) return active ? { from: now, avg: 0, measured: null } : null;
  const total = span(id, start, now);
  if (total.avg == null || !active && total.avg < (s ? 0.5 : 1)) return null;
  // Best report on the ground since the storm began.
  const since = data.now.slice(19), near = (got('measured', id) || []).filter(x => new Date(x.time) > new Date(start + ':00' + since)).sort((x, y) => y.in - x.in)[0];
  return { from: start, avg: total.avg, min: total.min, max: total.max, earlier: start === m.time[0], measured: near || null };
}
function trend(id) {
  const b = data.baseline; if (!b || !b.days[id]) return null;
  const shared = days().filter(d => b.days[id][d] != null && daySpan(id, d).avg != null);
  if (!shared.length) return null;
  return { diff: shared.reduce((s, d) => s + daySpan(id, d).avg - b.days[id][d], 0), since: b.at };
}
const resort = id => data.resorts.find(r => r.id === id);
// One missed check is not "old": the last good data stays current for 75 minutes.
const isOld = s => !s.ok_at || Date.now() - new Date(s.ok_at) > 75 * 60000;
const oldTag = s => isOld(s) ? ` <span class="old">${s.ok_at ? 'Old data' : 'Not available'}</span>` : '';

/* ---------- page parts ---------- */
const ICON = {
  powder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 2v20M3.3 7l17.4 10M20.7 7 3.3 17M9 3.5l3 3 3-3M9 20.500l3-3 3 3"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 20h20zM12 10v4M12 17v.01"/></svg>'
};
const line = d => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
Object.assign(ICON, {
  sun: line('M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M4.900 4.900l1.400 1.400M17.700 17.700l1.400 1.400M4.900 19.100l1.400-1.400M17.700 6.300l1.400-1.400'),
  rain: line('M7 15a4 4 0 0 1 0-8 5.500 5.500 0 0 1 10.500 1.500A3.300 3.300 0 0 1 17 15M8 18l-1 3M12 18l-1 3M16 18l-1 3'),
  wind: line('M3 9h11a3 3 0 1 0-3-3M3 13h15a3 3 0 1 1-3 3M3 17h7'),
  cold: line('M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0M12 9v8'),
  cloud: line('M7 18a4 4 0 0 1 0-8 5.500 5.500 0 0 1 10.500 1.500A3.300 3.300 0 0 1 17 18z')
});

// What matters most over the next three ski days at one mountain, most important first.
// Uses ski hours (8 AM to 4 PM); today drops out after 3 PM.
function outlook(id) {
  const w = got('weather', id), r = resort(id);
  if (!w || !got('models', id)) return null;
  const d = w.daily, h = w.hourly, from = thisHour(), start = data.now.slice(11, 13) >= '15' ? plusHours(today(), 24).slice(0, 10) : today();
  const dayWord = x => x === today() ? 'today' : x === plusHours(today(), 24).slice(0, 10) ? 'tomorrow' : part(x, { weekday: 'long' });
  const list = d.time.map((day, i) => ({ day, i })).filter(x => x.day >= start).slice(0, 3).map(({ day, i }) => {
    const hrs = h.time.map((t, n) => t >= day + 'T08:00' && t <= day + 'T16:00' && t >= from ? n : -1).filter(n => n >= 0);
    const vals = k => hrs.map(n => (h[k] || [])[n]).filter(n => n != null), chill = vals('apparent_temperature'), gust = vals('wind_gusts_10m');
    return { name: dayWord(day), snow: daySpan(id, day).avg || 0, rain: d.rain_sum[i] || 0, high: d.temperature_2m_max[i], low: d.temperature_2m_min[i],
      cloud: mean(vals('cloud_cover')), see: middle(vals('visibility')), chill: chill.length ? Math.min(...chill) : null,
      gust: gust.length ? Math.max(...gust) : d.wind_gusts_10m_max[i], ice: vals('weather_code').some(c => [56, 57, 66, 67].includes(c)) };
  });
  if (!list.length) return null;
  const found = [], days = a => a.length === 3 ? 'the next 3 days' : listNames(a.map(x => x.name)), most = (a, f) => a.reduce((x, y) => f(y) > f(x) ? y : x);
  const add = (icon, look, title, text, days) => found.push({ icon, look, title, text, days });
  const ice = list.filter(x => x.ice), rain = list.filter(x => x.rain >= 0.1), cold = list.filter(x => x.chill != null && x.chill <= -15), wind = list.filter(x => x.gust >= 45),
    blue = list.filter(x => x.cloud != null && x.cloud < 30 && x.snow < 0.5 && x.rain < 0.05 && x.gust < 40 && !(x.see < 15840)),
    warm = list.filter(x => x.high >= 40 && x.rain < 0.05), fog = list.filter(x => x.see != null && x.see < 3300 && x.snow < 1);
  if (ice.length) add('warn', 'watch', `Icy mix possible ${days(ice)}`, `freezing rain or drizzle possible ${days(ice)}`);
  if (rain.length) add('rain', 'watch', `Rain ${days(rain)}`, `rain ${days(rain)}, up to ${most(rain, x => x.rain).rain.toFixed(1)}" in a day`);
  const snow = span(id, from, plusHours(from, 72)).avg, st = findStorm(id);
  if (snow >= 1) add('powder', 'powder', st && st.from <= from ? 'More snow on the way' : 'Snow on the way', `about ${inches(snow)} of snow in the next 3 days`);
  if (cold.length) add('cold', 'watch', `Bitter cold ${days(cold)}`, `feels as cold as ${deg(most(cold, x => -x.chill).chill)} ${days(cold)}, so cover your skin`);
  if (wind.length) add('wind', 'watch', `Strong wind ${days(wind)}`, `gusts up to ${Math.round(most(wind, x => x.gust).gust)} mph ${days(wind)}, which can put lifts on hold`);
  if (blue.length) add('sun', 'powder', blue.length > 1 ? 'Bluebird days ahead' : `Bluebird day ${blue[0].name}`, `sunny skies ${days(blue)}, with a high of ${deg(most(blue, x => x.high).high)}`);
  if (warm.length) add('sun', 'watch', `Warm and soft ${days(warm)}`, `highs up to ${deg(most(warm, x => x.high).high)} ${days(warm)}, so expect soft snow`);
  if (fog.length) add('cloud', 'watch', `Low visibility ${days(fog)}`, `fog or low cloud ${days(fog)}`);
  if (!found.length) {
    const highs = list.map(x => Math.round(x.high)), lo = Math.min(...highs), hi = Math.max(...highs), cloud = mean(list.map(x => x.cloud).filter(n => n != null));
    add('cloud', 'watch', 'Quiet weather ahead', `${cover(cloud).toLowerCase() || 'no big weather'} with highs ${lo === hi ? `near ${deg(hi)}` : `of ${lo} to ${deg(hi)}`} and little or no new snow over the next 3 days`);
  }
  const text = found.slice(0, 3).map(f => f.text), up = t => t[0].toUpperCase() + t.slice(1);
  return { ...found[0], title: `${found[0].title} at ${r.name}`, text: text.map(up).join('. ') + '.' };
}
const listNames = a => a.length < 3 ? a.join(' and ') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];

function banners() {
  let html = '';
  const coming = data.resorts.map(r => ({ r, s: next48(r.id) })).filter(x => x.s.avg != null && x.s.avg >= limits.forecast);
  const fell = data.resorts.map(r => ({ r, n: got('reports', r.id)?.new24 })).filter(x => x.n != null && x.n >= limits.reported);
  if (coming.length || fell.length) {
    const lines = [];
    if (coming.length) lines.push(`Next 48 hours: ${coming.map(x => `${esc(x.r.name)} about ${inches(x.s.avg)}`).join(' · ')}`);
    if (fell.length) lines.push(`Reported in the last 24 hours: ${fell.map(x => `${esc(x.r.name)} ${inches(x.n)}`).join(' · ')}`);
    const names = [...new Set([...fell, ...coming].map(x => x.r.name))];
    html += `<div class="banner powder">${ICON.powder}<strong>Powder alert for ${names.length === data.resorts.length ? 'all seven mountains' : esc(listNames(names))}</strong><div>${lines.join('<br>')}</div></div>`;
  }
  // No powder coming to the chosen mountain: say what is most relevant there instead.
  if (![...coming, ...fell].some(x => x.r.id === selected)) {
    const o = outlook(selected);
    if (o) html += `<div class="banner ${o.look}">${ICON[o.icon]}<strong>${esc(o.title)}</strong><div>${esc(o.text)}</div></div>`;
  }
  const groups = {};
  for (const r of data.resorts) for (const a of got('alerts', r.id) || []) {
    if (a.ends && new Date(a.ends) < Date.now()) continue;
    const g = groups[a.event + a.ends] ||= { a, names: [], texts: new Set() };
    if (!g.names.includes(r.name)) g.names.push(r.name);
    g.texts.add(a.description + (a.instruction ? '\n\n' + a.instruction : ''));
  }
  for (const { a, names, texts } of Object.values(groups))
    html += `<div class="banner official">${ICON.warn}<strong>${esc(a.event)}${a.ends ? ` until ${esc(stamp(a.ends))}` : ''}</strong>
      <details><summary>${names.length === data.resorts.length ? 'All seven mountains' : esc(listNames(names))}. Read the full notice</summary>${[...texts].map(t => `<pre>${esc(t)}</pre>`).join('')}${a.link ? `<p><a href="${esc(a.link)}" target="_blank" rel="noopener">See the full warning</a></p>` : ''}</details></div>`;
  html += `<details class="settings"><summary>Powder alert settings</summary>
    <label>Forecast in 48 hours, at least <input type="number" min="1" max="48" step="1" data-limit="forecast" value="${limits.forecast}"> in</label>
    ${PHONE ? '' : `<label>Reported in 24 hours, at least <input type="number" min="1" max="48" step="1" data-limit="reported" value="${limits.reported}"> in</label>`}</details>`;
  const open = $('banners').querySelector('.settings')?.open;
  put('banners', html);
  if (open) $('banners').querySelector('.settings').open = true;
}

function tabs() {
  const focus = document.activeElement?.dataset?.resort;
  put('tabs', data.resorts.map(r => {
    const s = next48(r.id);
    return `<button type="button" data-resort="${r.id}" aria-pressed="${r.id === selected}"><span>${esc(r.name)}</span><span><b>${inches(s.avg)}</b><small>next 48 hours${s.avg == null ? '' : `<br>models say ${range(s.min, s.max)}`}</small></span></button>`;
  }).join(''));
  if (focus) document.querySelector(`[data-resort="${focus}"]`)?.focus();
}

function storm() {
  const r = resort(selected), s = findStorm(selected), t = trend(selected), f = fallen(selected, s), live = !!f;
  // Storm first when snow is in the forecast, otherwise weather first.
  const wx = $('weather-section'), stormFirst = !!s || live || !got('models', selected);
  if (stormFirst !== ($('storm').nextElementSibling === wx)) stormFirst ? wx.before($('storm')) : wx.after($('storm'));
  const rows = [];
  if (s) {
    rows.push(['Timing', `${s.from <= thisHour() ? 'Now' : when(s.from)} to ${when(s.to)}, approximately`]);
    if (s.peak) rows.push(['Heaviest', `${when(s.peak.from)} to ${when(s.peak.to)}, about ${inches(s.peak.avg)}`]);
  }
  if (t) rows.push(['Trend', Math.abs(t.diff) < 0.3 ? `Steady since ${stamp(t.since)}` : `7-day total ${t.diff > 0 ? 'up' : 'down'} ${inches(Math.abs(t.diff))} since ${stamp(t.since)}`]);
  if (f) rows.push(['Fallen so far, estimate', f.avg < 0.1 ? 'Just getting started' : `About ${inches(f.avg)} since ${f.earlier ? 'before ' : ''}${when(f.from).replace('Today', 'today')}`]);
  if (f?.measured) rows.push(['Most measured nearby', `${inches(f.measured.in)} at ${f.measured.city}, ${Math.max(1, Math.round(f.measured.miles))} mi away, ${stamp(f.measured.time)}`]);
  const head = !got('models', selected) ? 'Forecast not available yet' : !s ? live ? `Storm winding down at ${r.name}` : `No storm of 1" or more in sight for ${r.name}` : live ? `Current storm at ${r.name}` : `Next storm at ${r.name}`;
  put('storm', `<h2>${esc(head)}${oldTag(src('models'))}</h2>
    ${s ? `<div class="now"><p class="temp">${range(s.min, s.max)}</p><p><strong>Average ${inches(s.avg)}</strong><br>${s.list.length} models, near ${r.upper_ft.toLocaleString()} ft</p></div>` : ''}
    ${rows.length ? `<dl class="facts">${rows.map(([a, b]) => `<div><dt>${a}</dt><dd>${esc(b)}</dd></div>`).join('')}</dl>` : ''}`);
}

/* ---------- weather ---------- */
const deg = n => n == null ? '–' : Math.round(n) + '°';
const compass = d => d == null ? '' : ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8];
function miles(ft) {
  if (ft == null) return '–';
  const m = ft / 5280;
  return m >= 10 ? '10+ mi' : m < 0.1 ? 'Under 0.1 mi' : `${m < 3 ? Math.round(m * 10) / 10 : Math.round(m)} mi`;
}
const seeing = ft => ft == null ? '' : ft < 1320 ? 'very poor' : ft < 5280 ? 'poor' : ft < 15840 ? 'fair' : 'good';
const cover = n => n == null ? '' : n < 25 ? 'Sunny' : n < 60 ? 'Partly cloudy' : n < 85 ? 'Mostly cloudy' : 'Cloudy';
const CODES = [[0, 'Clear'], [1, 'Mostly clear'], [2, 'Partly cloudy'], [3, 'Cloudy'], [48, 'Fog'], [55, 'Drizzle'], [57, 'Freezing drizzle'], [61, 'Light rain'], [63, 'Rain'], [65, 'Heavy rain'], [67, 'Freezing rain'], [71, 'Light snow'], [73, 'Snow'], [75, 'Heavy snow'], [77, 'Snow grains'], [82, 'Rain showers'], [86, 'Snow showers'], [99, 'Thunderstorm']];
const sky = c => (CODES.find(([max]) => c <= max) || [0, ''])[1];
const middle = a => { const v = a.filter(n => n != null).sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : null; };

function weather() {
  const r = resort(selected), s = src('weather'), w = got('weather', selected);
  $('weather-title').textContent = `Weather at ${r.name}`;
  if (!w) {
    put('weather-note', ''); put('weather', `<p>${s.error ? 'Weather could not be loaded. It will try again soon.' : 'Loading weather…'}</p>`);
    $('week-drop').hidden = true; return;
  }
  $('week-drop').hidden = false;
  const c = w.current, d = w.daily, h = w.hourly, t = d.time.indexOf(today());
  put('weather-note', `Model estimate near ${r.upper_ft.toLocaleString()} ft${s.ok_at ? `, loaded ${esc(clock(s.ok_at))}` : ''}.${oldTag(s)}`);
  const facts = [
    ['Visibility', c.visibility == null ? null : `${miles(c.visibility)}, ${seeing(c.visibility)}`],
    ['Wind', `${Math.round(c.wind_speed_10m)} mph ${compass(c.wind_direction_10m)}`], ['Gusts', `${Math.round(c.wind_gusts_10m)} mph`],
    ['Cloud cover', c.cloud_cover == null ? null : `${Math.round(c.cloud_cover)}%`], ['Humidity', c.relative_humidity_2m == null ? null : `${Math.round(c.relative_humidity_2m)}%`],
    ['Freezing level', c.freezing_level_height == null ? null : c.freezing_level_height < 500 ? 'Ground level' : `${(Math.round(c.freezing_level_height / 100) * 100).toLocaleString()} ft`],
    ['Rain or snow today', t < 0 || d.precipitation_probability_max[t] == null ? null : `${d.precipitation_probability_max[t]}% chance`],
    ['Sunset', t < 0 ? null : part(d.sunset[t], { hour: 'numeric', minute: '2-digit' })]].filter(x => x[1]);
  put('weather', `<div class="now"><p class="temp">${deg(c.temperature_2m)}<span>F</span></p><p><strong>${sky(c.weather_code)}</strong><br>Feels like ${deg(c.apparent_temperature)}</p></div>
    <dl class="facts">${facts.map(([a, b]) => `<div><dt>${a}</dt><dd>${esc(b)}</dd></div>`).join('')}</dl>`);

  // Sky, visibility and wind chill cover ski hours only. Snow is the same model average used everywhere else.
  put('week', `<table><thead><tr><th scope="col">Day</th><th scope="col" class="t">Sky</th><th scope="col">High / low</th><th scope="col">Feels like</th><th scope="col">Visibility</th><th scope="col">Wind</th><th scope="col">Gusts</th><th scope="col">Rain or snow</th><th scope="col">Snow</th><th scope="col">Rain</th></tr></thead><tbody>${d.time.map((day, i) => {
    if (day < today()) return '';
    const hrs = h.time.map((x, n) => x >= day + 'T08:00' && x <= day + 'T16:00' ? n : -1).filter(n => n >= 0);
    const see = middle(hrs.map(n => h.visibility[n])), cloud = mean(hrs.map(n => h.cloud_cover[n]).filter(n => n != null)), cold = hrs.map(n => h.apparent_temperature[n]).filter(n => n != null);
    const snow = daySpan(selected, day).avg, rain = d.rain_sum[i], wet = rain >= 0.05, chance = d.precipitation_probability_max[i];
    const look = snow >= 0.5 && wet ? 'Snow and rain' : snow >= 4 ? 'Heavy snow' : snow >= 1 ? 'Snow' : wet ? 'Rain' : snow >= 0.3 ? 'Light snow' : see != null && see < 3300 ? 'Fog or low cloud' : cover(cloud);
    return `<tr><th scope="row">${dayName(day)}</th><td class="t">${look || '–'}</td><td>${deg(d.temperature_2m_max[i])} / ${deg(d.temperature_2m_min[i])}</td><td>${cold.length ? deg(Math.min(...cold)) : '–'}</td><td>${miles(see)}</td><td>${Math.round(d.wind_speed_10m_max[i])} mph ${compass(d.wind_direction_10m_dominant[i])}</td><td>${Math.round(d.wind_gusts_10m_max[i])} mph</td><td>${chance == null ? '–' : chance + '%'}</td><td>${inches(snow)}</td><td>${rain == null ? '–' : rain < 0.01 ? '0"' : rain.toFixed(2) + '"'}</td></tr>`;
  }).join('')}</tbody></table>`);
  put('week-note', 'Sky, visibility and the coldest “feels like” are for 8 AM to 4 PM. Wind and gusts are the day’s strongest. Clouds sitting on the summit can make visibility much worse than shown. The rain or snow chance comes from a different model than the snow amount, so they sometimes disagree.');
}

function conditions() {
  const r = resort(selected), site = `<a href="${esc(r.site)}" target="_blank" rel="noopener">`;
  $('cond-title').textContent = `${r.name} conditions right now`;
  if (PHONE) { put('cond', `<p>${site}Read today's report on ${esc(r.name)}'s site</a></p>`); return; }
  const s = src('conditions_' + selected), c = s.data, rep = got('reports', selected);
  if (!c) { put('cond-note', ''); put('cond', `<p>${s.error ? `Could not read this report: ${esc(s.error)}.` : 'Loading this report…'} ${site}See it on their site</a></p>`); return; }
  const older = c.posted && new Date(c.posted).toLocaleDateString('en-CA', { timeZone: TZ }) !== today();
  put('cond-note', `From ${esc(r.name)}'s ${site}own report</a>${c.posted ? `, written ${esc(stamp(c.posted))}` : ''}.${older ? ' <span class="old">Not from today</span>' : ''}${oldTag(s)}`);
  const facts = [['Surface', c.surface], ['Also', c.surface2], ['Snow depth', rep?.depth], ['New snow', c.new], ['New, 24 hr', c.new24], ['New, 48 hr', c.new48], ['Season total', c.season],
    ['Lifts open', c.lifts || rep?.lifts], ['Trails open', c.trails || rep?.runs], ['Groomed', c.groomed && `${c.groomed} trails`]].filter(x => x[1]);
  const lag = c.totals_posted && Date.now() - new Date(c.totals_posted) > 864e5;
  put('cond', `<dl class="facts">${facts.map(([a, b]) => `<div><dt>${a}</dt><dd>${esc(b.replace(/\s*\/\s*/, ' / '))}</dd></div>`).join('')}</dl>
    ${lag ? `<p class="note">${esc(r.name)} last updated its snow totals ${esc(new Date(c.totals_posted).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: TZ }))}, so newer snow may be missing.</p>` : ''}
    <div class="cond">${c.flash ? `<p class="flash">${esc(c.flash)}</p>` : ''}<p class="lead">${esc(c.summary)}</p>
    <details><summary>Read the full message</summary><pre>${esc(c.message)}</pre></details></div>`);
}

// Splits the storm into parts of the day, then joins neighbors with similar snowfall.
function stormSteps(id, s) {
  const name = t => {
    const h = +t.slice(11, 13), d = dayName(t);
    if (d === 'Today') return h < 6 ? 'Early this morning' : h < 12 ? 'This morning' : h < 18 ? 'This afternoon' : 'Tonight';
    return h < 6 ? `Early ${d}` : `${d} ${h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'night'}`;
  };
  const steps = [];
  for (let a = s.from; a < s.to;) {
    const b0 = plusHours(a, 6 - (+a.slice(11, 13) % 6)), b = b0 < s.to ? b0 : s.to;
    const rate = (span(id, a, b).avg || 0) / ((wall(b) - wall(a)) / 36e5) * 6; // inches per 6 hours
    const kind = rate < 1 ? 'light' : rate < 3 ? 'steady' : 'heavy', prev = steps[steps.length - 1];
    if (prev && prev.kind === kind) { prev.to = b; prev.end = name(a); } else steps.push({ kind, from: a, to: b, start: name(a), end: name(a) });
    a = b;
  }
  // A trace at either end isn't worth its own step.
  const tiny = p => (span(id, p.from, p.to).avg || 0) < 0.1;
  if (steps.length > 1 && tiny(steps[0])) { const p = steps.shift(); Object.assign(steps[0], { from: p.from, start: p.start }); }
  if (steps.length > 1 && tiny(steps[steps.length - 1])) { const p = steps.pop(); Object.assign(steps[steps.length - 1], { to: p.to, end: p.end }); }
  const lower = t => t.replace(/^(Early|This|Tonight)/, w => w.toLowerCase());
  return steps.map(p => ({ ...p, label: p.start === p.end ? p.start : `${p.start} to ${lower(p.end)}`, ...span(id, p.from, p.to), soFar: span(id, s.from, p.to).avg }));
}
function timeline() {
  const r = resort(selected), s = findStorm(selected), title = `<h3>Storm timeline for ${esc(r.name)}</h3>`;
  if (!got('models', selected)) { put('timeline', `${title}<p>Forecast not available yet.</p>`); return; }
  const f = fallen(selected, s), down = f ? f.avg : 0;
  if (!s) { put('timeline', `${title}<p>${f ? `The storm is winding down. About ${inches(f.avg)} has fallen since ${esc(when(f.from).replace('Today', 'today'))}, with less than 1" still to come.` : 'No storm of 1" or more in the 7-day forecast.'}</p>`); return; }
  const at = t => `${hourName(t)} ${dayName(t) === 'Today' ? 'today' : dayName(t)}`;
  const start = s.from <= thisHour() ? 'Snow is likely falling now' : `Snow starts around ${at(s.from)}`;
  const word = { light: 'light snow or a lull', steady: 'steady snow', heavy: 'heavy snow' };
  put('timeline', `${title}<p class="lead">${esc(`${start}, is heaviest from ${at(s.peak.from)} to ${at(s.peak.to)}, and winds down around ${at(s.to)}. ${down >= 0.1 ? `About ${inches(down)} has fallen so far, with about ${inches(s.avg)} more to come` : `Expect about ${inches(s.avg)} in all`} near ${r.upper_ft.toLocaleString()} ft.`)}</p>
    <ol class="steps">${stormSteps(selected, s).map(p => `<li class="${p.kind}"><span>${esc(p.label)}: ${word[p.kind]}</span><b>${inches(p.avg)}</b><small>Storm total by ${esc(at(p.to))}: ${inches(p.soFar + down)}</small></li>`).join('')}</ol>
    <p class="note">Average of the weather models, for snow only. Times are approximate.${oldTag(src('models'))}</p>`);
}

function chart() {
  document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === view));
  const r = resort(selected);
  $('chart-title').textContent = `${r.name}: snow ${view === '7d' ? 'by day' : 'by 6-hour block'}`;
  $('chart-note').textContent = `Bars show the model average in inches. The thin line runs from the lowest model to the highest.`;
  let pts;
  if (view === '7d') pts = days().map(d => ({ label: dayName(d), sub: part(d, { month: 'short', day: 'numeric' }), ...daySpan(selected, d) }));
  else pts = [...Array(8)].map((_, i) => { const a = plusHours(thisHour(), i * 6), b = plusHours(a, 6); return { label: hourName(a), sub: dayName(a), long: `${when(a)} to ${when(b)}`, ...span(selected, a, b) }; });
  if (!pts.length || pts.every(p => p.avg == null)) { put('chart', '<p>No forecast data yet.</p>'); return; }
  const W = Math.max(330, Math.min(1032, $('chart').clientWidth || 1032)), H = 270, L = 30, B = 44, T = 14;
  const max = Math.max(...pts.map(p => p.max || 0), 1), step = [0.5, 1, 2, 3, 5, 10, 20].find(s => max / s <= 5) || 40, top = Math.ceil(max / step) * step;
  const y = v => T + (H - T - B) * (1 - v / top), bw = (W - L) / pts.length, base = y(0);
  let g = '';
  for (let v = 0; v <= top + 1e-9; v += step) g += `<line class="grid" x1="${L}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  pts.forEach((p, i) => {
    const cx = L + bw * (i + 0.5), w = 24, h = base - y(p.avg || 0), rad = Math.min(4, h);
    if (h > 0.5) g += `<path class="bar" d="M${cx - w / 2} ${base}V${base - h + rad}q0 ${-rad} ${rad} ${-rad}H${cx + w / 2 - rad}q${rad} 0 ${rad} ${rad}V${base}z"/>`;
    if (p.max > 0.1) g += `<path class="rng" fill="none" d="M${cx + 18} ${y(p.min)}V${y(p.max)}m-3 0h6M${cx + 15} ${y(p.min)}h6"/>`;
    if (p.avg >= 0.1) g += `<text class="v" x="${cx}" y="${base - h - 6}" text-anchor="middle">${inches(p.avg)}</text>`;
    g += `<text x="${cx}" y="${H - 24}" text-anchor="middle">${esc(p.label)}</text><text x="${cx}" y="${H - 8}" text-anchor="middle">${esc(p.sub)}</text>`;
    const tip = p.avg == null ? 'No data' : [p.long || `${p.label}, ${p.sub}`, `Average ${inches(p.avg)}`, ...p.list.map(m => `${m.name}: ${inches(m.total)}`)].join('\n');
    g += `<rect class="hit" tabindex="0" role="img" aria-label="${esc(tip.replace(/\n/g, ', '))}" data-tip="${esc(tip)}" x="${L + bw * i}" y="${T}" width="${bw}" height="${H - T}"/>`;
  });
  put('chart', `<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="Snow forecast chart">${g}</svg>`);
}

function sourceTable() {
  const r = resort(selected), ds = days(), nws = got('nws', selected), ots = got('reports', selected);
  $('sources-title').textContent = `What each forecast says for ${r.name}`;
  const sum = v => v.some(n => n == null) ? null : v.reduce((a, b) => a + b, 0);
  const row = (name, note, vals, total, cls = '') => `<tr class="${cls}"><th scope="row">${name}<small>${note}</small></th>${vals.map(v => `<td>${inches(v)}</td>`).join('')}<td><b>${inches(total)}</b></td></tr>`;
  let html = `<table><thead><tr><th scope="col">Source</th>${ds.map(d => `<th scope="col">${dayName(d)}<br>${part(d, { month: 'short', day: 'numeric' })}</th>`).join('')}<th scope="col">Total</th></tr></thead><tbody>`;
  const avg = ds.map(d => daySpan(selected, d).avg);
  html += row('Model average', `near ${r.upper_ft.toLocaleString()} ft`, avg, sum(avg), 'avg');
  for (const m of data.models) { const v = ds.map(d => daySpan(selected, d).list.find(x => x.id === m.id)?.total ?? null); html += row(esc(m.name), esc(m.note), v, sum(v)); }
  if (nws) { const v = ds.map(d => { const x = nws.days[d]; return x && (d === today() || x.hours >= 20) ? x.in : null; }); html += row('Weather Service' + oldTag(src('nws')), `near ${nws.elevation_ft.toLocaleString()} ft, issued ${esc(stamp(nws.issued))}`, v, sum(v)); }
  if (ots) { const v = ds.map(d => ots.forecast[d] ?? null); html += row('OnTheSnow' + oldTag(src('reports')), 'their own forecast', v, sum(v)); }
  put('sourcetable', html + '</tbody></table>');
  $('table-note').textContent = 'Inches per day. A dash means that source has no full forecast for the day, so it gets no total. ' + (PHONE ? 'The Weather Service uses another elevation, so it is not part of the average.' : 'Weather Service and OnTheSnow use other elevations, so they are not part of the average.');
}

function compare() {
  const ds = days();
  put('compare', `<table><thead><tr><th scope="col">Mountain</th>${ds.map(d => `<th scope="col">${dayName(d)}</th>`).join('')}<th scope="col">7-day total</th></tr></thead><tbody>${data.resorts.map(r => {
    const v = ds.map(d => daySpan(r.id, d).avg);
    return `<tr><th scope="row">${esc(r.name)}<small>near ${r.upper_ft.toLocaleString()} ft</small></th>${v.map(n => `<td>${inches(n)}</td>`).join('')}<td><b>${v.some(n => n == null) ? '–' : inches(v.reduce((a, b) => a + b, 0))}</b></td></tr>`;
  }).join('')}</tbody></table>`);
}

function reports() {
  if (PHONE) {
    put('reports-note', 'New snow, depth, lifts and trails, on each site.');
    put('reports', `<table><tbody>${data.resorts.map(r => `<tr><th scope="row">${esc(r.name)}</th><td><a href="${esc(r.report_url)}" target="_blank" rel="noopener">OnTheSnow</a></td><td><a href="${esc(r.site)}" target="_blank" rel="noopener">Resort site</a></td></tr>`).join('')}</tbody></table>`);
    return;
  }
  const s = src('reports');
  put('reports-note', `Reported by the resorts, collected by OnTheSnow.${s.ok_at ? ` Checked ${esc(clock(s.ok_at))}.` : ''}${oldTag(s)}`);
  put('reports', `<table><thead><tr><th scope="col">Mountain</th><th scope="col">New, 24 hr</th><th scope="col">New, 3 days</th><th scope="col">Depth</th><th scope="col">Lifts</th><th scope="col">Trails</th><th scope="col">Resort updated</th></tr></thead><tbody>${data.resorts.map(r => {
    const x = got('reports', r.id);
    const cells = x ? [inches(x.new24), inches(x.new3d), esc(x.depth || '–'), esc(x.lifts || '–'), esc(x.runs || '–'), x.updated ? esc(ago(x.updated)) + (Date.now() - new Date(x.updated) > 864e5 ? ' <span class="old">Old</span>' : '') : '–'] : Array(6).fill('–');
    return `<tr><th scope="row"><a href="${esc(r.site)}" target="_blank" rel="noopener">${esc(r.name)}</a></th>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  }).join('')}</tbody></table>`);
}

// The chosen mountain's cameras. put() leaves them alone on a data refresh, so video keeps playing.
function cams() {
  const r = resort(selected), live = r.cams.filter(c => c.embed), links = r.cams.filter(c => !c.embed);
  put('cams', `<h3>${esc(r.name)} webcams</h3>
    <div class="stakes">${live.map(c => `<div><iframe src="${esc(c.embed)}" title="${esc(r.name + ' webcam: ' + c.name)}" loading="lazy" allow="encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe><p><a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a></p></div>`).join('')}</div>
    ${links.length ? `<p class="note">${links.map(c => `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>`).join(' · ')}</p>` : ''}`);
}

function notes() {
  const s = src('discussion'), d = s.data;
  if (!d) { put('notes', '<p>Not available yet.</p>'); return; }
  const key = d.text.match(/\.KEY MESSAGES\.\.\.([\s\S]*?)&&/);
  const tidy = t => t.trim().split(/\n\s*\n/).map(p => p.replace(/\s*\n\s*/g, ' ')).join('\n\n');
  put('notes-time', `National Weather Service Burlington, covering northern Vermont and New York. Issued ${esc(stamp(d.issued))}.${oldTag(s)}`);
  put('notes', `${key ? `<pre>${esc(tidy(key[1]))}</pre>` : ''}<details style="margin-top:12px"><summary>Read the full discussion</summary><pre>${esc(d.text)}</pre></details>`);
}

function feeds() {
  put('feeds', `<ul>${Object.values(data.sources).map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a> (${esc(s.via)}): ${s.ok_at ? `last loaded ${esc(stamp(s.ok_at))}` : 'not loaded yet'}${oldTag(s)}${s.error ? ` Last try failed: ${esc(s.error)}` : ''}</li>`).join('')}</ul>
  <p class="note">${PHONE ? 'Checked when you open this page, then every 30 minutes while it stays open.' : 'Checked every 30 minutes while this page is open and your Mac is awake.'} The weather models themselves publish new runs every 1 to 12 hours, so some checks find nothing new.</p>`);
}

function header() {
  if (offline) { put('updated', `<span class="old">Tracker stopped</span> ${data ? 'Showing the last data loaded.' : 'Reload the page, or start the tracker again.'}`); $('refresh').disabled = true; return; }
  if (!data) return;
  const list = Object.values(data.sources), ok = list.map(s => s.ok_at).filter(Boolean).sort((a, b) => new Date(a) - new Date(b)).pop(), bad = list.filter(isOld).map(s => s.name);
  const running = data.refreshing;
  put('updated', running ? 'Checking for new data…' : ok ? `Updated <strong>${esc(clock(ok))}</strong> (${ago(ok)}). Next check ${esc(clock(data.next_check))}.${bad.length ? ` <span class="old">${bad.length > 2 ? `${bad.length} sources` : esc(bad.join(' and '))} out of date</span>` : ''}` : 'No data loaded yet.');
  $('refresh').disabled = running;
}

function render() {
  if (!data) return;
  if (!resort(selected)) selected = 'sugarbush';
  for (const f of [header, banners, tabs, storm, weather, conditions, timeline, chart, sourceTable, compare, reports, cams, notes, feeds]) {
    try { f(); } catch (e) { console.error(f.name, e); }
  }
}

let timer;
async function load() {
  clearTimeout(timer);
  try {
    if (PHONE) data = SNOW.payload();
    else {
      const res = await fetch('/api/data', { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
    }
    offline = false; render();
  } catch (e) { offline = true; header(); }
  timer = setTimeout(load, data?.refreshing ? 2000 : 60000);
}

/* ---------- interactions ---------- */
document.addEventListener('click', e => {
  const r = e.target.closest('[data-resort]'), v = e.target.closest('[data-view]');
  if (r) { selected = r.dataset.resort; store.set('resort', selected); render(); }
  if (v) { view = v.dataset.view; chart(); }
});
document.addEventListener('change', e => {
  const k = e.target.dataset?.limit; if (!k) return;
  const n = Number(e.target.value); if (!(n >= 1)) { e.target.value = limits[k]; return; }
  limits = { ...limits, [k]: n }; store.set('limits', limits); banners();
});
$('refresh').addEventListener('click', async () => {
  $('refresh').disabled = true;
  try {
    const { started } = PHONE ? SNOW.refresh() : await (await fetch('/api/refresh', { method: 'POST' })).json();
    if (started) { put('updated', 'Checking for new data…'); setTimeout(load, 1000); }
    else { put('updated', 'Just checked. Try again in a minute.'); setTimeout(() => load(), 4000); }
  } catch { offline = true; header(); }
});
const tip = $('tip');
function showTip(el, x, y) {
  tip.textContent = ''; el.dataset.tip.split('\n').forEach((t, i) => { const d = document.createElement(i ? 'div' : 'strong'); d.textContent = t; tip.append(d); });
  tip.hidden = false;
  tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8)) + 'px';
  tip.style.top = Math.max(8, Math.min(y + 14, innerHeight - tip.offsetHeight - 8)) + 'px';
}
$('chart').addEventListener('pointermove', e => { const h = e.target.closest('.hit'); h ? showTip(h, e.clientX, e.clientY) : tip.hidden = true; });
$('chart').addEventListener('pointerleave', () => { tip.hidden = true; });
$('chart').addEventListener('focusin', e => { const h = e.target.closest('.hit'); if (h) { const b = h.getBoundingClientRect(); showTip(h, b.left, b.top); } });
$('chart').addEventListener('focusout', () => { tip.hidden = true; });
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => data && chart(), 150); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

/* ---------- radar forecast ---------- */
function radar() {
  if (!window.L) { $('map').textContent = 'The radar map could not load. Check your internet connection.'; return; }
  const map = L.map('map', { minZoom: 5, maxZoom: 10, scrollWheelZoom: false }).setView([44.25, -72.9], 7);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors, forecast radar from NOAA HRRR via Iowa State University' }).addTo(map);
  let all = '', frames = [], at = 0, hold = 0, marked = false;
  let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Load only the frame on screen and the next two, to keep downloads small.
  const layer = f => f.layer ||= L.tileLayer(data.sources.radar.data.tiles.replace('{frame}', f.id), { opacity: 0, maxNativeZoom: 8, maxZoom: 10 }).addTo(map);
  function show(i) {
    if (!frames.length) return;
    at = (i + frames.length) % frames.length;
    [0, 1, 2].forEach(n => layer(frames[(at + n) % frames.length]));
    frames.forEach((f, n) => f.layer && f.layer.setOpacity(n === at ? 0.7 : 0));
    const h = Math.round((new Date(frames[at].time) - Date.now()) / 36e5);
    const text = `${stamp(frames[at].time)}${h > 0 ? `, ${h} hr from now` : ', about now'}`;
    $('frame').value = at; $('frame').setAttribute('aria-valuetext', text); $('radar-time').textContent = text;
  }
  const label = () => { $('play').textContent = playing ? 'Pause' : 'Play'; };
  function sync() {
    const s = data && data.sources.radar;
    if (!s) return;
    if (!s.data) { $('radar-time').textContent = s.error ? 'The radar forecast is not available right now.' : 'Loading…'; return; }
    // Drop hours that have already passed, keeping the one closest to now.
    const next = s.data.frames.filter(f => new Date(f.time) > Date.now() - 30 * 60000), key = next.map(f => f.id).join();
    if (key !== all) {
      const was = frames[at]?.time;
      frames.forEach(f => f.layer && map.removeLayer(f.layer));
      all = key; frames = next.map(f => ({ ...f }));
      $('frame').max = Math.max(0, frames.length - 1);
      if (frames.length) show(Math.max(0, frames.findIndex(f => f.time === was))); else $('radar-time').textContent = 'The radar forecast is out of date.';
    }
    put('radar-note', frames.length ? `What radar is expected to look like through ${esc(stamp(frames[frames.length - 1].time))}, from the HRRR weather model run at ${esc(stamp(s.data.run))}. Hourly at first, then every 3 hours. It is a forecast, so timing and location can shift.${oldTag(s)}` : '');
  }
  setInterval(() => {
    sync();
    if (!marked && data) {
      marked = true;
      const side = { sugarbush: 'left', bolton: 'left', smuggs: 'left', killington: 'right', jay: 'right', stowe: 'right', madriver: 'right' };
      data.resorts.forEach(r => L.circleMarker([r.lat, r.lon], { radius: 5, color: '#fff', weight: 2, fillColor: '#14232e', fillOpacity: 1 }).addTo(map).bindTooltip(esc(r.name), { permanent: true, direction: side[r.id], className: 'place', offset: [side[r.id] === 'left' ? -6 : 6, 0] }));
    }
    if (!playing || document.hidden || !frames.length) return;
    if (at === frames.length - 1 && hold++ < 2) return; // pause briefly on the last frame
    if (frames[at].layer?.isLoading() && hold++ < 6) return; // wait for slow images
    hold = 0; show(at + 1);
  }, 800);
  $('play').onclick = () => { playing = !playing; label(); };
  $('frame').oninput = e => { playing = false; label(); show(Number(e.target.value)); };
  label();
}
// Dropdowns always start closed, even when the browser brings back a page it had kept open.
addEventListener('pageshow', () => document.querySelectorAll('details').forEach(d => { d.open = false; }));
load(); radar(); setInterval(header, 20000);
