'use strict';
// Phone version: loads public forecasts straight from their sources, with no server.
// Offers the same data the Mac tracker's server provides, so both share one app.js.
const SNOW = (() => {
  const { resorts, models, sources: info, refresh_seconds: EVERY } = window.SNOW_CONFIG;
  const TZ = 'America/New_York', IEM = 'https://mesonet.agron.iastate.edu';
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or private browsing */ } };
  let saved = read('snow-data-8', {}), history = read('snow-history-7', []), grids = read('snow-grids', {});
  let lastTry = 0, wait = EVERY * 1000, busy = null;

  const wallFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // Vermont wall-clock time with its UTC offset, such as 2026-12-28T09:00:00-05:00.
  function vermont(ms) {
    const p = Object.fromEntries(wallFormat.formatToParts(ms).map(x => [x.type, x.value]));
    const wall = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
    const off = Math.round((Date.parse(wall + 'Z') - ms) / 60000), a = Math.abs(off), two = n => String(n).padStart(2, '0');
    return `${wall}${off < 0 ? '-' : '+'}${two(Math.floor(a / 60))}:${two(a % 60)}`;
  }

  // Weather sites hiccup often, so give each request a second chance before calling it failed.
  async function json(url) {
    try { return await once(url); }
    catch (e) {
      if (/^HTTP 4(?!29)/.test(e.message)) throw e;
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
      return once(url);
    }
  }
  async function once(url) {
    const stop = new AbortController(), t = setTimeout(() => stop.abort(), 30000);
    try {
      const r = await fetch(url, { signal: stop.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { throw new Error(e.name === 'AbortError' ? 'took too long' : e.message === 'Failed to fetch' || e.message === 'Load failed' ? 'no connection' : e.message); }
    finally { clearTimeout(t); }
  }
  const perResort = async fn => Object.fromEntries(await Promise.all(resorts.map(async (r, i) => [r.id, await fn(r, i)])));

  async function openMeteo(extra) {
    const q = new URLSearchParams({
      latitude: resorts.map(r => r.lat).join(), longitude: resorts.map(r => r.lon).join(), elevation: resorts.map(r => Math.round(r.upper_ft * 0.3048)).join(),
      timezone: TZ, forecast_days: 7, precipitation_unit: 'inch', temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', ...extra
    });
    const rows = await json('https://api.open-meteo.com/v1/forecast?' + q);
    if (!Array.isArray(rows) || rows.length !== resorts.length) throw new Error('unexpected data');
    return rows;
  }

  const load = {
    async models() {
      const rows = await openMeteo({ hourly: 'snowfall', past_days: 3, models: models.map(m => m.id).join() });
      return perResort((r, i) => {
        const h = rows[i].hourly, snow = Object.fromEntries(models.map(m => [m.id, h['snowfall_' + m.id]]));
        if (Object.values(snow).every(v => !v || v.every(n => n == null))) throw new Error('no model data');
        return { time: h.time, snow };
      });
    },
    async weather() {
      const rows = await openMeteo({ daily: 'temperature_2m_max,temperature_2m_min,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,precipitation_probability_max,rain_sum,sunset',
        hourly: 'visibility,cloud_cover,apparent_temperature,wind_gusts_10m,weather_code', current: 'temperature_2m,apparent_temperature,relative_humidity_2m,visibility,cloud_cover,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,freezing_level_height' });
      return perResort((r, i) => ({ daily: rows[i].daily, hourly: rows[i].hourly, current: rows[i].current }));
    },
    // Weather Service amounts come in multi-hour blocks (mm); spread each over its hours.
    nws: () => perResort(async r => {
      const point = `https://api.weather.gov/points/${r.lat},${r.lon}`;
      const findGrid = async () => { grids[r.id] = (await json(point)).properties.forecastGridData; write('snow-grids', grids); };
      let p;
      if (!grids[r.id]) await findGrid();
      try { p = (await json(grids[r.id])).properties; }
      catch (e) { if (!/^HTTP 4/.test(e.message)) throw e; await findGrid(); p = (await json(grids[r.id])).properties; }
      if (p.snowfallAmount.uom !== 'wmoUnit:mm') throw new Error('unexpected snow unit');
      const days = {};
      for (const v of p.snowfallAmount.values) {
        const [start, dur] = v.validTime.split('/'), m = dur.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/) || [], n = (+m[1] || 0) * 24 + (+m[2] || 0);
        for (let i = 0; i < n; i++) {
          const d = days[vermont(Date.parse(start) + i * 36e5).slice(0, 10)] ||= { in: 0, hours: 0 };
          d.in += (v.value || 0) / 25.4 / n; d.hours++;
        }
      }
      return { days, issued: p.updateTime, elevation_ft: Math.round(p.elevation.value * 0.328084) * 10 };
    }),
    // Official warnings. When weather.gov's warning service is down, Iowa State's copy of the same warnings fills in.
    async alerts() {
      try {
        return await perResort(async r => (await json(`https://api.weather.gov/alerts/active?point=${r.lat},${r.lon}`)).features.map(({ properties: p }) => ({
          id: p.id, event: p.event, severity: p.severity, headline: p.headline, description: p.description, instruction: p.instruction, onset: p.onset, ends: p.ends || p.expires
        })));
      } catch (e) {
        console.warn('alerts: weather.gov', e.message, '- using Iowa State');
        const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
        return perResort(async r => (await json(`${IEM}/json/vtec_events_bypoint.py?lat=${r.lat}&lon=${r.lon}&sdate=${day(-7)}&edate=${day(8)}`)).events
          .filter(v => Date.parse(v.expire) > Date.now())
          .map(v => ({
            id: v.url, event: v.name, onset: v.issue, ends: v.expire, link: IEM + v.url,
            description: `In effect from ${new Date(v.issue).toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: TZ })}. The National Weather Service's warning site is not responding, so this comes from Iowa State University's copy.`
          })));
      }
    },
    // Snow measured on the ground by spotters and stations, within 12 miles of each mountain.
    async measured() {
      const utc = ms => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, ''), rad = Math.PI / 180;
      const all = (await json(`${IEM}/geojson/lsr.geojson?wfos=BTV&sts=${utc(Date.now() - 4 * 864e5)}&ets=${utc(Date.now() + 36e5)}`)).features
        .map(f => ({ p: f.properties, at: f.geometry.coordinates })).filter(x => x.p.typetext === 'SNOW' && Number(x.p.magf) > 0);
      return perResort(async r => all.map(({ p, at: [lon, lat] }) => ({
        in: Number(p.magf), city: p.city, time: /Z$/.test(p.valid) ? p.valid : p.valid + 'Z', miles: Math.hypot((lat - r.lat) * 69, (lon - r.lon) * 69 * Math.cos(r.lat * rad))
      })).filter(x => x.miles <= 12));
    },
    async discussion() {
      const latest = (await json('https://api.weather.gov/products/types/AFD/locations/BTV'))['@graph'][0];
      const p = await json(`https://api.weather.gov/products/${latest.id}`);
      return { issued: p.issuanceTime, text: p.productText.trim() };
    },
    // Forecast radar: hourly run to 18 hours, longer 6-hourly run to 48 hours.
    async radar() {
      const [short, long] = await Promise.all(['1080', '2880'].map(async m => Date.parse((await json(`${IEM}/data/gis/images/4326/hrrr/refp_${m}.json`)).model_init_utc)));
      const id = (init, m) => `F${String(m).padStart(4, '0')}-${new Date(init).toISOString().replace(/\D/g, '').slice(0, 12)}`;
      const frames = [];
      for (let m = 0; m <= 1080; m += 60) frames.push([short + m * 6e4, id(short, m)]);
      for (let m = 0; m <= 2880; m += 180) if (long + m * 6e4 > short + 1080 * 6e4) frames.push([long + m * 6e4, id(long, m)]);
      return { run: new Date(short).toISOString(), tiles: `${IEM}/cache/tile.py/1.0.0/hrrr::REFP-{frame}/{z}/{x}/{y}.png`, frames: frames.map(([t, f]) => ({ time: new Date(t).toISOString(), id: f })) };
    }
  };

  function dailyAverages(m) {
    const byModel = Object.values(m.snow).filter(Boolean).map(vals => {
      const d = {}; m.time.forEach((t, i) => (d[t.slice(0, 10)] ||= []).push(vals[i])); return d;
    });
    const out = {};
    for (const d of new Set(m.time.map(t => t.slice(0, 10)))) {
      const sums = byModel.map(x => x[d]).filter(v => v.every(n => n != null)).map(v => v.reduce((a, b) => a + b, 0));
      if (sums.length) out[d] = sums.reduce((a, b) => a + b, 0) / sums.length;
    }
    return out;
  }
  // Remember recent forecasts so the page can say whether a storm is trending up or down.
  function remember() {
    const s = saved.models; if (!s?.data || s.error) return;
    history = [...history, { at: s.ok_at, days: Object.fromEntries(resorts.map(r => [r.id, dailyAverages(s.data[r.id])])) }].filter(h => Date.now() - new Date(h.at) < 2 * 864e5);
    write('snow-history-7', history);
  }

  function refresh() {
    if (busy) return busy;
    lastTry = Date.now();
    busy = Promise.all(Object.entries(load).map(async ([k, fn]) => {
      try { saved[k] = { data: await fn(), ok_at: vermont(Date.now()), error: null }; }
      catch (e) { console.warn(k, e.message); saved[k] = { data: null, ok_at: null, ...saved[k], error: String(e.message).slice(0, 200) }; }
    })).then(() => {
      // After a failed check, such as no signal on the lift, try again in 3 minutes.
      wait = Object.values(saved).some(s => s.error) ? 3 * 60000 : EVERY * 1000;
      remember(); write('snow-data-8', saved);
    }).finally(() => { busy = null; });
    return busy;
  }

  return {
    // Returns what is on hand right away and starts a check in the background when one is due.
    payload() {
      if (!busy && Date.now() - lastTry >= wait) refresh();
      const now = Date.now();
      return {
        now: vermont(now), refreshing: !!busy, refresh_seconds: EVERY, next_check: vermont(lastTry + wait), resorts, models,
        sources: Object.fromEntries(Object.keys(load).map(k => [k, { ...info[k], ...saved[k] }])),
        baseline: history.find(h => { const age = now - new Date(h.at); return age >= 36e5 && age <= 864e5; }) || null
      };
    },
    refresh() { const started = !busy && Date.now() - lastTry >= 60000; if (started) refresh(); return { started }; }
  };
})();
window.SNOW = SNOW;
