'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const TZ = 'America/New_York';
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private browsing */ } }
};
const PHONE = !!window.SNOW; // set by sources.js in the phone version, which has no server
let data = null, offline = false, selected = store.get('resort', 'sugarbush'), view = store.get('view', '7d');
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
function trend(id) {
  const b = data.baseline; if (!b || !b.days[id]) return null;
  const shared = days().filter(d => b.days[id][d] != null && daySpan(id, d).avg != null);
  if (!shared.length) return null;
  return { diff: shared.reduce((s, d) => s + daySpan(id, d).avg - b.days[id][d], 0), since: b.at };
}
const resort = id => data.resorts.find(r => r.id === id);
const isOld = s => !s.ok_at || s.error || Date.now() - new Date(s.ok_at) > 75 * 60000;
const oldTag = s => isOld(s) ? ` <span class="old">${s.ok_at ? 'Old data' : 'Not available'}</span>` : '';

/* ---------- page parts ---------- */
const ICON = {
  powder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 2v20M3.3 7l17.4 10M20.7 7 3.3 17M9 3.5l3 3 3-3M9 20.500l3-3 3 3"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 20h20zM12 10v4M12 17v.01"/></svg>'
};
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
    html += `<div class="banner powder">${ICON.powder}<strong>Powder alert for ${names.length === data.resorts.length ? 'all five mountains' : esc(listNames(names))}</strong><div>${lines.join('<br>')}</div></div>`;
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
      <details><summary>${names.length === data.resorts.length ? 'All five mountains' : esc(listNames(names))}. Read the full notice</summary>${[...texts].map(t => `<pre>${esc(t)}</pre>`).join('')}</details></div>`;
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
  const r = resort(selected), s = findStorm(selected), w = got('weather', selected), t = trend(selected);
  const wd = w?.daily, i = wd ? wd.time.indexOf(today()) : -1;
  const rows = [];
  if (s) {
    rows.push(['Timing', `${s.from <= thisHour() ? 'Now' : when(s.from)} to ${when(s.to)}, approximately`]);
    if (s.peak) rows.push(['Heaviest', `${when(s.peak.from)} to ${when(s.peak.to)}, about ${inches(s.peak.avg)}`]);
  }
  if (t) rows.push(['Trend', Math.abs(t.diff) < 0.3 ? `Steady since ${stamp(t.since)}` : `7-day total ${t.diff > 0 ? 'up' : 'down'} ${inches(Math.abs(t.diff))} since ${stamp(t.since)}`]);
  if (w) rows.push(['Now', `${Math.round(w.current.temperature_2m)}°F, wind ${Math.round(w.current.wind_speed_10m)} mph (model estimate)`]);
  if (i >= 0) rows.push(['Today', `${Math.round(wd.temperature_2m_min[i])}° to ${Math.round(wd.temperature_2m_max[i])}°F, gusts to ${Math.round(wd.wind_gusts_10m_max[i])} mph`]);
  const head = !got('models', selected) ? 'Forecast not available yet' : !s ? `No storm of 1" or more in sight for ${r.name}` : s.from <= thisHour() ? `Current storm at ${r.name}` : `Next storm at ${r.name}`;
  put('storm', `<h2>${esc(head)}${oldTag(src('models'))}</h2>
    ${s ? `<div><div class="big">${range(s.min, s.max)}</div><p class="bigcap">Average ${inches(s.avg)} across ${s.list.length} models<br>near ${r.upper_ft.toLocaleString()} ft</p></div>` : ''}
    <dl>${rows.map(([a, b]) => `<dt>${a}</dt><dd>${esc(b)}</dd>`).join('')}</dl>`);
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
  if (!s) { put('timeline', `${title}<p>No storm of 1" or more in the 7-day forecast.</p>`); return; }
  const at = t => `${hourName(t)} ${dayName(t) === 'Today' ? 'today' : dayName(t)}`;
  const start = s.from <= thisHour() ? 'Snow is likely falling now' : `Snow starts around ${at(s.from)}`;
  const word = { light: 'light snow or a lull', steady: 'steady snow', heavy: 'heavy snow' };
  put('timeline', `${title}<p class="lead">${esc(`${start}, is heaviest from ${at(s.peak.from)} to ${at(s.peak.to)}, and winds down around ${at(s.to)}. Expect about ${inches(s.avg)} in all near ${r.upper_ft.toLocaleString()} ft.`)}</p>
    <ol class="steps">${stormSteps(selected, s).map(p => `<li class="${p.kind}"><span>${esc(p.label)}: ${word[p.kind]}</span><b>${inches(p.avg)}</b><small>Storm total by ${esc(at(p.to))}: ${inches(p.soFar)}</small></li>`).join('')}</ol>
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

function cams() {
  if (last.cams) return; // never reload live video
  const stakes = data.resorts.flatMap(r => r.cams.filter(c => c.stake).map(c => ({ ...c, r })));
  put('cams', `<div class="stakes">${stakes.map(c => `<div><iframe src="${esc(c.embed)}" title="${esc(c.r.name + ' ' + c.name)}" loading="lazy" allow="encrypted-media; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe><p><a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.r.name)}: ${esc(c.name.toLowerCase())}</a></p></div>`).join('')}</div>
    <h3>Other webcams</h3><p class="note">Only Sugarbush has a labeled snow stake cam so far.</p>
    <dl class="camlist">${data.resorts.map(r => `<dt>${esc(r.name)}</dt><dd>${r.cams.filter(c => !c.stake).map(c => `<a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name)}</a>`).join(' · ')}</dd>`).join('')}</dl>`);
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
  const list = Object.values(data.sources), ok = list.map(s => s.ok_at).filter(Boolean).sort((a, b) => new Date(a) - new Date(b)).pop(), bad = list.filter(isOld).length;
  const running = data.refreshing;
  put('updated', running ? 'Checking for new data…' : ok ? `Updated <strong>${esc(clock(ok))}</strong> (${ago(ok)}). Next check ${esc(clock(data.next_check))}.${bad ? ` <span class="old">${bad} source${bad > 1 ? 's' : ''} out of date</span>` : ''}` : 'No data loaded yet.');
  $('refresh').disabled = running;
}

function render() {
  if (!data) return;
  if (!resort(selected)) selected = 'sugarbush';
  for (const f of [header, banners, tabs, storm, conditions, timeline, chart, sourceTable, compare, reports, cams, notes, feeds]) {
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
  if (v) { view = v.dataset.view; store.set('view', view); chart(); }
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
      const side = { sugarbush: 'left', bolton: 'left', smuggs: 'left', killington: 'right', jay: 'right' };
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
load(); radar(); setInterval(header, 20000);
