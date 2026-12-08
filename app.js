// Better Maps: Leaflet + OpenStreetMap services, no build step.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const status = msg => ($('status').textContent = msg || '');
const run = fn => new Promise(ok => ok(fn())).catch(e => e.name !== 'AbortError' && status('⚠️ ' + e.message));

// ---------- map ----------
const map = L.map('map', { zoomControl: false }).setView([40.7128, -74.006], 13);
L.control.zoom({ position: 'bottomright' }).addTo(map);
// Vector map, so labels can be clicked and shown in any language.
const streets = L.maplibreGL({ style: 'https://tiles.openfreemap.org/styles/liberty',
  attribution: '<a href="https://openfreemap.org">OpenFreeMap</a> © OpenMapTiles © OpenStreetMap contributors' }).addTo(map);
const gl = streets.getMaplibreMap();
// isStyleLoaded() turns false for a moment after every change, so remember the first load instead.
let glReady = false;
gl.once('load', () => (glReady = true));
map.createPane('sat').style.zIndex = 150; // under the vector map's labels
const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { pane: 'sat', maxZoom: 19, attribution: 'Imagery © Esri' });
// Satellite keeps the vector map on top with only its labels and icons showing (like Google's satellite view),
// so names stay clickable and in the chosen language.
const mapOnly = L.layerGroup();
L.control.layers({ Map: mapOnly.addTo(map), Satellite: satellite }, null, { position: 'bottomright' }).addTo(map);
// Dark mode recolours the same map (so its icons and stations stay), turning light colours dark and dark text light.
const COLOR_PROPS = ['background-color', 'fill-color', 'fill-outline-color', 'line-color', 'fill-extrusion-color', 'text-color', 'text-halo-color'];
const cvs = document.createElement('canvas').getContext('2d');
function darkColor(c, text = false) {
  cvs.fillStyle = '#000'; cvs.fillStyle = c;
  const f = cvs.fillStyle; // "#rrggbb" when opaque, "rgba(r, g, b, a)" otherwise
  const [r, g, bl, a] = f[0] === '#' ? [...[1, 3, 5].map(i => parseInt(f.slice(i, i + 2), 16) / 255), 1]
    : f.match(/[\d.]+/g).map((v, i) => i < 3 ? v / 255 : +v);
  const max = Math.max(r, g, bl), min = Math.min(r, g, bl), l = (max + min) / 2, d = max - min;
  const sat = d && d / (1 - Math.abs(2 * l - 1));
  const h = !d ? 0 : max === r ? ((g - bl) / d + 6) % 6 : max === g ? (bl - r) / d + 2 : (r - g) / d + 4;
  // Muted colours; near-greys get Google's night blue-grey tint.
  const grey = sat * 0.35 < 0.08;
  return `hsla(${grey ? 215 : Math.round(h * 60)}, ${grey ? 18 : Math.round(sat * 35)}%, ${Math.round(((text ? 0.5 : 0.13) + (1 - l) * (text ? 0.4 : 0.62)) * 100)}%, ${a})`;
}
console.assert(darkColor('#ffffff').startsWith('hsla(215, 18%, 13%') && darkColor('#000').startsWith('hsla(215, 18%, 75%'), 'darkColor');
// Recolour every colour inside a style value, including zoom-based expressions.
const darkValue = (v, text) => typeof v === 'string' ? (CSS.supports('color', v) ? darkColor(v, text) : v)
  : Array.isArray(v) ? v.map(x => darkValue(x, text)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, darkValue(x, text)])) : v;
let dark = localStorage.getItem('dark') ? localStorage.getItem('dark') === '1' : matchMedia('(prefers-color-scheme: dark)').matches;

// One place decides every layer's look from its original style: satellite and/or dark.
const origPaint = {}, origVis = {};
function restyle() {
  document.body.classList.toggle('dark', dark);
  if (!glReady) return;
  const sat = map.hasLayer(satellite);
  for (const l of gl.getStyle().layers) {
    origVis[l.id] ??= l.layout?.visibility ?? 'visible';
    origPaint[l.id] ??= Object.fromEntries(COLOR_PROPS.filter(k => l.paint?.[k] !== undefined).map(k => [k, l.paint[k]]));
    const pattern = l.paint?.['fill-pattern'] || l.paint?.['line-pattern']; // light hatching that glares at night
    gl.setLayoutProperty(l.id, 'visibility', (sat && l.type !== 'symbol') || (dark && pattern) ? 'none' : origVis[l.id]);
    const names = l.type === 'symbol' && JSON.stringify(l.layout?.['text-field'] ?? '').includes('"name'); // not road-number shields
    for (const [k, v] of Object.entries(origPaint[l.id]))
      gl.setPaintProperty(l.id, k, sat && names && k === 'text-color' ? '#fff' : sat && names && k === 'text-halo-color' ? 'rgba(0,0,0,.75)'
        : dark ? darkValue(v, k === 'text-color') : v);
  }
}
restyle();
$('darkBtn').setAttribute('aria-pressed', dark);
$('darkBtn').onclick = () => {
  dark = !dark;
  localStorage.setItem('dark', dark ? '1' : '0');
  $('darkBtn').setAttribute('aria-pressed', dark);
  restyle();
};
gl.on('load', restyle);
// The map's own shop/food/transit icons are tiny by default; draw them bigger so they read at a glance.
gl.on('load', () => {
  for (const l of gl.getStyle().layers)
    if (/^poi_/.test(l.id) && l.layout?.['icon-image']) {
      gl.setLayoutProperty(l.id, 'icon-size', l.id === 'poi_transit' ? 1 : 1.4);
      gl.setLayoutProperty(l.id, 'text-size', 13);
    }
});
map.on('baselayerchange', restyle);
L.control.scale({ position: 'bottomleft' }).addTo(map);

const searchLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const meMarker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
let here = null;

// Google's own Street View page opens free with no key; it covers far more of the world than any open source.
const gsvUrl = ([lat, lon]) => `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lon}`;
// A place card like Google's: photo, name, type, action buttons, then details filled in when it opens.
const popupHtml = (name, ll, extra = '') =>
  `<div class="place"><div class="heroSlot"></div><h3>${esc(name)}</h3>${extra ? `<div class="sub">${extra}</div>` : ''}` +
  `<div class="acts"><button class="act dirHere" data-ll="${ll}" data-name="${esc(name)}"><i>➦</i>Directions</button>` +
  `<a class="act" href="${gsvUrl(ll)}" target="_blank" rel="noopener"><i>🚶</i>Street view</a>` +
  `<button class="act save" data-ll="${ll}" data-name="${esc(name)}"><i>🔖</i>Save</button>` +
  `<button class="act share" data-ll="${ll}" data-name="${esc(name)}"><i>↗</i>Share</button></div>` +
  `<div class="info"><small>Loading details…</small></div></div>`;
L.Popup.prototype.options.autoPanPaddingTopLeft = L.point(16, 130); // keep cards clear of the search bar
document.addEventListener('click', e => {
  const b = e.target.closest('.share');
  if (!b) return;
  const url = `https://www.google.com/maps/search/?api=1&query=${b.dataset.ll}`;
  if (navigator.share) navigator.share({ title: b.dataset.name, url }).catch(() => {});
  else navigator.clipboard.writeText(`${b.dataset.name} ${url}`).then(() => status('Link copied'), () => status(url));
});

function locate() {
  return new Promise((ok, fail) => navigator.geolocation.getCurrentPosition(p => {
    here = [p.coords.latitude, p.coords.longitude];
    meMarker.setLatLng(here).addTo(map);
    ok(here);
  }, e => fail(new Error('Location unavailable: ' + e.message)), { enableHighAccuracy: true, timeout: 10000 }));
}
locate().then(ll => map.setView(ll, 15)).catch(() => {});

// ---------- live traffic (TomTom, with the user's own free key kept only in this browser) ----------
map.createPane('traffic').style.zIndex = 350; // above the base map, below routes and pins
const tomtomTiles = (kind, style, key) =>
  `https://api.tomtom.com/traffic/map/4/tile/${kind}/${style}/{z}/{x}/{y}.png?key=${encodeURIComponent(key)}&tileSize=256`;
let trafficLayer = null;
$('traffic').onclick = () => run(async () => {
  if (trafficLayer) {
    trafficLayer.remove();
    trafficLayer = null;
    $('traffic').setAttribute('aria-pressed', false);
    return status('');
  }
  const key = localStorage.getItem('tomtomKey') ||
    prompt('Paste your TomTom API key (free at developer.tomtom.com). It is saved only in this browser.')?.trim();
  if (!key) return;
  status('Checking your TomTom key…');
  // One test image first, so a wrong key shows a clear message instead of an empty map.
  const test = await fetch(tomtomTiles('flow', 'relative0', key).replace('{z}/{x}/{y}', '3/4/2'));
  if (!test.ok) {
    localStorage.removeItem('tomtomKey');
    throw new Error([401, 403].includes(test.status) ? 'TomTom did not accept that key. Click 🚦 Traffic to enter it again.'
      : `The traffic service answered with error ${test.status}. Try again later.`);
  }
  localStorage.setItem('tomtomKey', key);
  trafficLayer = L.layerGroup([
    L.tileLayer(tomtomTiles('flow', 'relative0', key), { pane: 'traffic', opacity: 0.85, maxZoom: 22, attribution: 'Traffic © TomTom' }),
    L.tileLayer(tomtomTiles('incidents', 's3', key), { pane: 'traffic', maxZoom: 22 }),
  ]).addTo(map);
  $('traffic').setAttribute('aria-pressed', true);
  status('Live traffic: green = moving freely, orange = slow, red = jammed. Icons mark accidents and roadworks.');
});

// ---------- language of place names ----------
let lang = localStorage.getItem('lang') || '';
$('lang').value = lang;
const originalFields = {};
const nameOf = props => (lang && lang !== 'local' && props[`name:${lang}`]) || props.name;
function applyLang() {
  for (const l of gl.getStyle().layers) {
    const field = l.layout?.['text-field'];
    if (!field || !JSON.stringify(field).includes('"name')) continue; // leave road-number shields alone
    originalFields[l.id] ??= field;
    gl.setLayoutProperty(l.id, 'text-field', !lang ? originalFields[l.id]
      : lang === 'local' ? ['get', 'name'] : ['coalesce', ['get', `name:${lang}`], ['get', 'name']]);
  }
}
gl.on('load', applyLang);
$('lang').onchange = () => {
  lang = $('lang').value;
  localStorage.setItem('lang', lang);
  if (glReady) applyLang();
};
const langParam = () => lang && lang !== 'local' ? `&accept-language=${lang}` : '';

// ---------- street view: with the 🚶 button on, click any street to see it ----------
let streetMode = false;
$('street').onclick = () => {
  streetMode = !streetMode;
  $('street').setAttribute('aria-pressed', streetMode);
  map.getContainer().style.cursor = streetMode ? 'crosshair' : '';
  status(streetMode ? 'Street view: click any street on the map.' : '');
};
async function showStreet(ll) {
  const popup = L.popup().setLatLng(ll).setContent('Looking for street photos…').openOn(map);
  // Panoramax: free, open street photos (best in France and parts of Europe), no key needed.
  const j = await fetch(`https://api.panoramax.xyz/api/search?place_position=${ll[1]},${ll[0]}&place_distance=0-100&limit=1`)
    .then(r => r.json()).catch(() => ({}));
  const pic = j.features?.[0];
  const viewer = pic && `https://api.panoramax.xyz/#focus=pic&pic=${pic.id}`;
  popup.setContent((pic
    ? `<a href="${esc(viewer)}" target="_blank" rel="noopener"><img class="hero" src="${esc(pic.assets.sd.href)}" alt="Street photo near this spot"></a>` +
      `<small>${esc((pic.properties.datetime || '').slice(0, 10))} · <a href="${esc(viewer)}" target="_blank" rel="noopener">walk around (Panoramax)</a></small><br>`
    : '<small>No open street photos right here.</small><br>') +
    `<a href="${gsvUrl(ll)}" target="_blank" rel="noopener">🚶 Open Google Street View here</a>`);
}

// Click a place name on the map to get its details and directions.
map.on('click', e => {
  if (streetMode) return run(() => showStreet([e.latlng.lat, e.latlng.lng]));
  if (!map.hasLayer(streets)) return;
  const p = gl.project([e.latlng.lng, e.latlng.lat]);
  const f = gl.queryRenderedFeatures([[p.x - 8, p.y - 8], [p.x + 8, p.y + 8]])
    .find(f => f.layer.type === 'symbol' && f.properties.name);
  if (!f) return;
  const ll = f.geometry.type === 'Point' ? [f.geometry.coordinates[1], f.geometry.coordinates[0]] : [e.latlng.lat, e.latlng.lng];
  const name = nameOf(f.properties);
  const kind = (f.properties.subclass || f.properties.class || f.sourceLayer || '').replace(/_/g, ' ');
  L.popup().setLatLng(ll).setContent(popupHtml(name, ll, esc(kind))).openOn(map);
});
$('locate').onclick = () => run(async () => map.flyTo(await locate(), 16));

// ---------- search ----------
async function geocode(q) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}&viewbox=${map.getBounds().toBBoxString()}${langParam()}`);
  if (!r.ok) throw new Error('Search failed');
  return r.json();
}

$('searchForm').onsubmit = e => {
  e.preventDefault();
  const k = catFor($('q').value);
  if (k) return setCat(k);
  if (cat) setCat(null);
  run(async () => {
    const hits = await geocode($('q').value);
    $('results').innerHTML = hits.length ? '' : '<div>No results</div>';
    for (const h of hits) {
      const div = document.createElement('div');
      div.textContent = h.display_name;
      div.onclick = () => {
        const ll = [+h.lat, +h.lon];
        searchLayer.clearLayers();
        L.marker(ll).bindPopup(popupHtml(h.name || h.display_name, ll, esc(h.display_name))).addTo(searchLayer).openPopup();
        map.flyTo(ll, 16);
        $('results').innerHTML = '';
      };
      $('results').append(div);
    }
  });
};

// Right-click / long-press anywhere: "what's here?"
map.on('contextmenu', e => run(async () => {
  const { lat, lng } = e.latlng;
  const j = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}${langParam()}`)).json();
  L.popup().setLatLng(e.latlng).setContent(popupHtml(j.display_name || `${lat.toFixed(5)}, ${lng.toFixed(5)}`, [lat, lng])).openOn(map);
}));

// ---------- description & photos for any place popup (Wikipedia + Wikimedia Commons) ----------
const wikiApi = (host, params) =>
  fetch(`https://${host}/w/api.php?format=json&origin=*&${new URLSearchParams(params)}`).then(r => r.json());
const words = s => s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// Does a Wikipedia title name this place? Most title words must be in the name, and a long name must share several words,
// so "Osaka" alone doesn't match "Osaka Tonkatsu, Dotonbori main store…".
function titleMatches(title, name) {
  const t = words(title), n = words(name);
  if (!t.length || !n.length) return false;
  return t.filter(w => n.includes(w)).length / t.length >= 0.5 && (n.length <= 4 || n.filter(w => t.includes(w)).length / n.length >= 0.3);
}
console.assert(titleMatches('Eiffel Tower', 'Tour Eiffel') && titleMatches('Louvre', 'Musée du Louvre'), 'title match');
console.assert(!titleMatches('Osaka', 'Osaka Tonkatsu (大阪とんかつ), Dotonbori main store, 1-1-10 Sennichimae, Chuo-ku, Osaka'), 'title no match');

// ---------- opening hours (OpenStreetMap's "Mo-Fr 09:00-18:00; Sa 10:00-14:00" format) ----------
const imperial = navigator.language === 'en-US';
const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
// Returns 7 lists (Mon..Sun) of [startMinute, endMinute], or null for formats this doesn't understand.
// shortcut: handles weekdays and times only (no holidays, months or "sunset"); those show as the raw text instead.
function parseHours(str) {
  const week = DAYS.map(() => []);
  const mins = hm => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
  for (let rule of str.split(';')) {
    rule = rule.trim().replace(/\s*,?\s*\bPH\b\s*(off|closed)?/g, '').trim(); // ignore public-holiday notes
    if (!rule) continue;
    if (rule === '24/7') { week.forEach((_, i) => (week[i] = [[0, 1440]])); continue; }
    const m = rule.match(/^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?,?)+)?\s*(.*)$/);
    const days = [];
    for (const part of (m[1] || 'Mo-Su').split(',').filter(Boolean)) {
      const [a, b = a] = part.split('-').map(d => DAYS.indexOf(d));
      for (let d = a; ; d = (d + 1) % 7) { days.push(d); if (d === b) break; } // "We-Mo" wraps past Sunday
    }
    const times = m[2].trim();
    let ranges;
    if (/^(off|closed)$/i.test(times)) ranges = [];
    else {
      ranges = times.split(/\s*,\s*/).map(t => t.match(/^(\d{1,2}:\d\d)-(\d{1,2}:\d\d)\+?$/));
      if (!ranges.length || ranges.some(r => !r)) return null;
      ranges = ranges.map(([, a, b]) => { const s = mins(a); let e = mins(b); if (e <= s) e += 1440; return [s, e]; });
    }
    for (const d of days) week[d] = ranges; // later rules override earlier ones, as in OpenStreetMap
  }
  return week;
}
const fmtHM = min => {
  const h = Math.floor(min / 60) % 24, m = String(min % 60).padStart(2, '0');
  return imperial ? `${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'}` : `${String(h).padStart(2, '0')}:${m}`;
};
// shortcut: uses this device's clock, so a place in another time zone can show the wrong open/closed; fine for nearby places.
function openState(week, now = new Date()) {
  const d = (now.getDay() + 6) % 7, t = now.getHours() * 60 + now.getMinutes();
  const late = week[(d + 6) % 7].find(([, e]) => e > 1440 && t < e - 1440); // still open from last night
  if (late) return { open: true, text: `Open · closes ${fmtHM(late[1])}` };
  const cur = week[d].find(([s, e]) => s <= t && t < e);
  if (cur) return { open: true, text: `Open · closes ${fmtHM(cur[1])}` };
  for (let i = 0; i < 7; i++) {
    const next = week[(d + i) % 7].find(([s]) => i > 0 || s > t);
    if (next) return { open: false, text: `Closed · opens ${fmtHM(next[0])}${i === 0 ? '' : i === 1 ? ' tomorrow' : ' ' + DAY_NAMES[(d + i) % 7]}` };
  }
  return { open: false, text: 'Closed' };
}
{
  const w = parseHours('Mo-Fr 09:00-18:00; Sa 10:00-02:00; Su off');
  const at = (day, hm) => openState(w, new Date(2026, 0, 5 + day, ...hm.split(':').map(Number))); // 5 Jan 2026 is a Monday
  console.assert(at(0, '10:00').open && !at(0, '19:00').open && at(6, '01:00').open && !at(6, '12:00').open, 'hours: open/closed');
  console.assert(at(6, '12:00').text.includes('tomorrow') && parseHours('We-Mo 10:30-17:30')[1].length === 0, 'hours: next/wrap');
  console.assert(parseHours('sunrise-sunset') === null && parseHours('24/7')[3][0][1] === 1440, 'hours: other formats');
}
const hoursHtml = oh => {
  const week = parseHours(oh), st = week && openState(week);
  const table = week ? DAY_NAMES.map((n, i) => `<tr><td>${n}</td><td>${week[i].length ? week[i].map(([s, e]) => `${fmtHM(s)}–${fmtHM(e % 1440)}`).join(', ') : 'Closed'}</td></tr>`).join('')
    : oh.split(';').map(r => `<tr><td>${esc(r.trim())}</td></tr>`).join(''); // as written, one rule per line
  return `<details class="hours"><summary>${st ? `<b class="${st.open ? 'open' : 'closed'}">${st.text.split(' · ')[0]}</b> · ${st.text.split(' · ')[1] ?? ''}` : 'Hours'}</summary><table>${table}</table></details>`;
};

// The place's own OpenStreetMap entry (address, hours, phone, website, features). Looked up by name right around the spot.
async function placeTags(name, [lat, lon]) {
  const d = 0.0015, box = [lon - d, lat + d, lon + d, lat - d].join(',');
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&extratags=1&addressdetails=1&bounded=1&viewbox=${box}&q=${encodeURIComponent(name)}${langParam()}`);
  return r.ok ? (await r.json())[0] ?? {} : {};
}

const yes = v => v && !/^(no|none)$/.test(v);
// What OpenStreetMap knows about a place, worded like Google's "highlights".
const highlights = t => [
  [t.takeaway, v => yes(v) && '🥡 Takeout'], [t.delivery, v => yes(v) && '🛵 Delivery'],
  [t.outdoor_seating, v => yes(v) && '☀️ Outdoor seating'],
  [t.reservation, v => /yes|recommended|required/.test(v) && `📅 Reservations${v === 'required' ? ' required' : ''}`],
  [t.wheelchair, v => v === 'yes' ? '♿ Wheelchair accessible' : v === 'limited' ? '♿ Partly accessible' : v === 'no' && '🚫 Not wheelchair accessible'],
  [t.internet_access, v => /wlan|wifi|yes/.test(v) && `📶 Wi-Fi${t['internet_access:fee'] === 'no' ? ' (free)' : ''}`],
  [t['diet:vegetarian'], v => yes(v) && `🥗 Vegetarian${v === 'only' ? ' only' : ' options'}`],
  [t['diet:vegan'], v => yes(v) && `🌱 Vegan${v === 'only' ? ' only' : ' options'}`],
  [t['diet:halal'], v => yes(v) && '☪️ Halal'], [t['diet:gluten_free'], v => yes(v) && '🌾 Gluten-free options'],
  [t.air_conditioning, v => yes(v) && '❄️ Air conditioning'], [t.smoking, v => v === 'no' && '🚭 No smoking'],
  [t.dog, v => yes(v) && '🐕 Dogs allowed'], [t.drive_through, v => yes(v) && '🚗 Drive-through'],
  [t.toilets, v => yes(v) && '🚻 Restrooms'],
  [t['payment:credit_cards'] || t['payment:cards'] || t['payment:debit_cards'], v => yes(v) && '💳 Cards accepted'],
  [t['payment:cash'], v => v === 'no' && '💵 No cash'],
  [t.fee, v => v === 'no' ? '🆓 Free entry' : v === 'yes' && '🎟️ Entry fee'],
  [t.stars, v => /^[1-7]/.test(v) && `${'⭐'.repeat(parseInt(v))} hotel`],
].map(([v, f]) => v && f(v)).filter(Boolean);
console.assert(highlights({ takeaway: 'yes', wheelchair: 'limited', delivery: 'no' }).join() === '🥡 Takeout,♿ Partly accessible', 'highlights');
const nice = v => v.split(';').map(x => x.trim().replace(/_/g, ' ')).map(x => x[0].toUpperCase() + x.slice(1)).join(', ');
const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
const row = (icon, html) => `<div class="fact"><span>${icon}</span><div>${html}</div></div>`;

async function placeInfoHtml(name, [lat, lon]) {
  const coord = `${lat}|${lon}`;
  const [osm, wiki, commons] = await Promise.all([
    placeTags(name, [lat, lon]).catch(() => ({})),
    // Wikipedia's own search, limited to articles near the place, ranks the right article first.
    wikiApi(`${lang && lang !== 'local' ? lang : 'en'}.wikipedia.org`, { action: 'query', generator: 'search',
      gsrsearch: `${name} nearcoord:3km,${lat},${lon}`, gsrlimit: 5, prop: 'extracts|pageimages|info', inprop: 'url',
      exintro: 1, explaintext: 1, exsentences: 3, exlimit: 20, piprop: 'thumbnail', pithumbsize: 400 }).catch(() => ({})),
    wikiApi('commons.wikimedia.org', { action: 'query', generator: 'geosearch', ggsnamespace: 6,
      ggscoord: coord, ggsradius: 150, ggslimit: 6, prop: 'imageinfo', iiprop: 'url', iiurlwidth: 300 }).catch(() => ({})),
  ]);
  const t = osm.extratags ?? {}, a = osm.address ?? {};
  // Only trust an article whose title matches the place name; nearby articles about other things would mislead.
  let page = Object.values(wiki.query?.pages ?? {})
    .filter(p => p.extract && titleMatches(p.title, name))
    .sort((x, y) => x.index - y.index)[0];
  if (!page && /^[a-z-]+:./.test(t.wikipedia ?? '')) { // the place names its own article: "fr:Musée du Louvre"
    const [wl, title] = [t.wikipedia.slice(0, t.wikipedia.indexOf(':')), t.wikipedia.slice(t.wikipedia.indexOf(':') + 1)];
    const j = await fetch(`https://${wl}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`).then(r => r.json()).catch(() => ({}));
    if (j.extract) page = { extract: j.extract, fullurl: j.content_urls?.desktop?.page, thumbnail: j.thumbnail };
  }
  const photos = Object.values(commons.query?.pages ?? {})
    .filter(p => /\.(jpe?g|png|webp)$/i.test(p.title) && p.imageinfo?.[0]?.thumburl).map(p => p.imageinfo[0]);
  const heroSrc = page?.thumbnail?.source || (/^https:\/\/.+\.(jpe?g|png|webp)$/i.test(t.image ?? '') && t.image);

  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const address = [street, a.city || a.town || a.village || a.suburb, a.postcode].filter(Boolean).join(', ');
  const site = t.website || t['contact:website'], phone = (t.phone || t['contact:phone'] || '').split(';')[0];
  const menu = t['website:menu'] || t['contact:menu'];
  const social = [['Instagram', t['contact:instagram']], ['Facebook', t['contact:facebook']]]
    .filter(([, u]) => /^https:\/\//.test(u ?? '')).map(([n, u]) => link(u, n));
  const hl = highlights(t);
  const body =
    (address ? row('📍', esc(address)) : '') +
    (t.opening_hours ? row('🕒', hoursHtml(t.opening_hours)) : '') +
    (t.cuisine ? row('🍽️', esc(nice(t.cuisine))) : '') +
    (phone ? row('📞', `<a href="tel:${esc(phone)}">${esc(phone)}</a>`) : '') +
    (site && /^https?:\/\//.test(site) ? row('🌐', link(site, new URL(site).hostname.replace(/^www\./, ''))) : '') +
    (menu && /^https?:\/\//.test(menu) ? row('📋', link(menu, 'Menu')) : '') +
    (t.email ? row('✉️', `<a href="mailto:${esc(t.email)}">${esc(t.email)}</a>`) : '') +
    (social.length ? row('💬', social.join(' · ')) : '') +
    (hl.length ? `<div class="hl">${hl.map(h => `<span>${esc(h)}</span>`).join('')}</div>` : '') +
    (page ? `<p class="desc">${esc(page.extract)} ${page.fullurl ? link(page.fullurl, 'Wikipedia') : ''}</p>`
      : t.description ? `<p class="desc">${esc(t.description)}</p>` : '') +
    (photos.length ? `<p class="photosHead">Photos nearby</p><div class="photos">${photos.map(i => `<a href="${esc(i.descriptionurl)}" target="_blank" rel="noopener"><img src="${esc(i.thumburl)}" alt="Photo taken nearby" loading="lazy"></a>`).join('')}</div>` : '');
  return { hero: heroSrc ? `<img class="hero top" src="${esc(heroSrc)}" alt="">` : '', body };
}

const infoCache = new WeakMap();
map.on('popupopen', async ({ popup }) => {
  if (infoCache.has(popup)) return;
  const base = popup.getContent();
  const btn = popup.getElement()?.querySelector('.dirHere');
  if (typeof base !== 'string' || !btn) return;
  infoCache.set(popup, '');
  markSave(popup.getElement());
  const info = await placeInfoHtml(btn.dataset.name, btn.dataset.ll.split(',').map(Number)).catch(() => ({ hero: '', body: '' }));
  const menuOpen = !!popup.getElement()?.querySelector('.saveMenu');
  popup.setContent(base.replace('<div class="heroSlot"></div>', info.hero)
    .replace('<div class="info"><small>Loading details…</small></div>', `<div class="info">${info.body}</div>`));
  markSave(popup.getElement());
  if (menuOpen) saveMenu(popup.getElement().querySelector('.save'));
});
map.on('popupopen', ({ popup }) => markSave(popup.getElement())); // cached cards too

// ---------- saved places: Google's three default lists, kept in this browser ----------
const LISTS = { fav: { label: 'Favorites', icon: '❤️', color: '#d93025' }, want: { label: 'Want to go', icon: '🚩', color: '#188038' },
  star: { label: 'Starred places', icon: '⭐', color: '#f29900' } };
let custom = JSON.parse(localStorage.getItem('lists') || '{}'); // your own lists: { id: { label, icon, color } }
Object.assign(LISTS, custom);
const PALETTE = ['#1a73e8', '#9334e6', '#e8710a', '#12b5cb', '#d01884', '#5f6368'];
// "🍕 Pizza spots" → icon 🍕, name "Pizza spots"; without a leading emoji the list gets 📌.
const parseListName = t => { const m = t.trim().match(/^(\p{Extended_Pictographic}️?)\s*(.*)$/u); return m ? { icon: m[1], label: m[2] || m[1] } : { icon: '📌', label: t.trim() }; };
console.assert(parseListName('🍕 Pizza').icon === '🍕' && parseListName('🍕 Pizza').label === 'Pizza' && parseListName('Date night').icon === '📌', 'parseListName');
function storeLists() { localStorage.setItem('lists', JSON.stringify(custom)); }
let saved = JSON.parse(localStorage.getItem('saved') || '[]'); // [{ list, name, kind, ll }]
const llKey = ll => ll.map(n => (+n).toFixed(5)).join(',');
const listsAt = key => saved.filter(s => llKey(s.ll) === key).map(s => s.list);
const savedLayer = L.layerGroup().addTo(map), savedPins = new Map();
function drawSaved() {
  savedLayer.clearLayers();
  savedPins.clear();
  for (const s of saved) {
    const key = llKey(s.ll);
    if (savedPins.has(key)) continue; // one pin per place, showing its first list
    const l = LISTS[s.list];
    savedPins.set(key, L.marker(s.ll, { title: s.name, icon: L.divIcon({ className: 'pin', html: `<span style="background:${l.color}"><i>${l.icon}</i></span>`,
      iconSize: [36, 44], iconAnchor: [18, 41], popupAnchor: [0, -40] }) }).bindPopup(popupHtml(s.name, s.ll, esc(s.kind))).addTo(savedLayer));
  }
  if ($('savedBox').open) renderSaved();
}
function markSave(el) {
  const b = el?.querySelector('.save');
  if (!b) return;
  const lists = listsAt(llKey(b.dataset.ll.split(',')));
  b.classList.toggle('on', lists.length > 0);
  b.innerHTML = lists.length ? `<i>${LISTS[lists[0]].icon}</i>Saved` : '<i>🔖</i>Save';
}
function saveMenu(b) {
  const place = b.closest('.place'), lists = listsAt(llKey(b.dataset.ll.split(',')));
  place.querySelector('.saveMenu')?.remove();
  b.closest('.acts').insertAdjacentHTML('afterend', `<div class="saveMenu">` + Object.entries(LISTS).map(([k, l]) =>
    `<button data-list="${k}" aria-pressed="${lists.includes(k)}">${l.icon} ${esc(l.label)}${lists.includes(k) ? '<b>✓</b>' : ''}</button>`).join('') +
    '<button data-newlist>＋ New list</button></div>');
}
function renderSaved() {
  $('savedList').innerHTML = (saved.length ? '' : '<p class="hint">No saved places yet. Open any place and tap 🔖 Save.</p>') + Object.entries(LISTS).map(([k, l]) => {
    const items = saved.map((s, i) => [s, i]).filter(([s]) => s.list === k);
    const del = custom[k] ? ` <button class="ghost" data-renlist="${k}" aria-label="Rename list ${esc(l.label)}" title="Rename list">✏️</button>` +
      ` <button class="ghost" data-dellist="${k}" aria-label="Delete list ${esc(l.label)}" title="Delete list">🗑</button>` : '';
    return items.length || custom[k] ? `<p class="resHead">${l.icon} ${esc(l.label)} · ${items.length}${del}</p>` + items.map(([s, i]) =>
      `<div data-saved="${i}"><span><b>${esc(s.name)}</b><small>${esc(s.kind)}</small></span>` +
      `<button class="ghost" data-unsave="${i}" aria-label="Remove ${esc(s.name)}" title="Remove">✕</button></div>`).join('') : '';
  }).join('') + '<button type="button" class="ghost" data-newlist>＋ New list</button>';
}
function storeSaved() { localStorage.setItem('saved', JSON.stringify(saved)); drawSaved(); }
$('savedBox').addEventListener('toggle', () => $('savedBox').open && renderSaved());
document.addEventListener('click', e => {
  const b = e.target.closest('.act.save'), li = e.target.closest('.saveMenu [data-list]');
  const un = e.target.closest('[data-unsave]'), row = e.target.closest('[data-saved]');
  const nl = e.target.closest('[data-newlist]'), dl = e.target.closest('[data-dellist]');
  if (nl) {
    const t = prompt('New list name (start with an emoji to give it an icon, e.g. "🍕 Pizza spots")');
    if (!t?.trim()) return;
    const id = 'c' + Date.now();
    LISTS[id] = custom[id] = { ...parseListName(t), color: PALETTE[Object.keys(custom).length % PALETTE.length] };
    storeLists();
    const sb = nl.closest('.place')?.querySelector('.act.save');
    if (!sb) return renderSaved();
    sb.closest('.place').querySelector('.saveMenu').remove();
    saveMenu(sb);
    return sb.closest('.place').querySelector(`[data-list="${id}"]`).click(); // save this place to the new list straight away
  }
  const rl = e.target.closest('[data-renlist]');
  if (rl) {
    const k = rl.dataset.renlist, l = LISTS[k];
    const t = prompt('Rename list (start with an emoji to change its icon)', l.icon === '📌' ? l.label : `${l.icon} ${l.label}`);
    if (!t?.trim()) return;
    Object.assign(l, parseListName(t)); // LISTS[k] and custom[k] are the same object
    storeLists(); drawSaved(); renderSaved();
    return status('List renamed');
  }
  if (dl) {
    const k = dl.dataset.dellist, n = saved.filter(s => s.list === k).length;
    if (!confirm(`Delete the list "${LISTS[k].label}"${n ? ` and its ${n} saved place${n > 1 ? 's' : ''}` : ''}?`)) return;
    delete LISTS[k]; delete custom[k];
    saved = saved.filter(s => s.list !== k);
    storeLists(); storeSaved(); renderSaved();
    map.closePopup(); // an open card may still show the deleted list
    return status('List deleted');
  }
  if (b) return b.closest('.place').querySelector('.saveMenu') ? b.closest('.place').querySelector('.saveMenu').remove() : saveMenu(b);
  if (li) {
    const sb = li.closest('.place').querySelector('.act.save'), key = llKey(sb.dataset.ll.split(','));
    const i = saved.findIndex(s => s.list === li.dataset.list && llKey(s.ll) === key);
    if (i >= 0) saved.splice(i, 1);
    else saved.push({ list: li.dataset.list, name: sb.dataset.name, kind: li.closest('.place').querySelector('.sub')?.textContent.slice(0, 80) ?? '',
      ll: sb.dataset.ll.split(',').map(Number) });
    storeSaved();
    status(i >= 0 ? `Removed from ${LISTS[li.dataset.list].label}` : `Saved to ${LISTS[li.dataset.list].label}`);
    markSave(li.closest('.leaflet-popup'));
    return saveMenu(sb);
  }
  if (un) { saved.splice(+un.dataset.unsave, 1); return storeSaved(); }
  if (row) {
    const s = saved[+row.dataset.saved];
    map.setView(s.ll, Math.max(map.getZoom(), 16));
    savedPins.get(llKey(s.ll))?.openPopup();
  }
});
drawSaved();

// ---------- directions ----------
const fmtDist = m => imperial
  ? (m < 160 ? `${Math.round(m * 3.281)} ft` : `${(m / 1609.34).toFixed(1)} mi`)
  : (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const fmtTime = s => s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`;
const VERB = { depart: 'Start', turn: 'Turn', 'new name': 'Continue', continue: 'Continue', roundabout: 'Take the roundabout',
  rotary: 'Take the roundabout', merge: 'Merge', 'on ramp': 'Take the ramp', 'off ramp': 'Take the exit', fork: 'Keep', 'end of road': 'Turn' };
const stepText = s => s.maneuver.type === 'arrive' ? 'Arrive at destination'
  : [VERB[s.maneuver.type] ?? 'Continue', s.maneuver.type !== 'depart' && s.maneuver.modifier, s.name && 'onto ' + s.name].filter(Boolean).join(' ');

async function resolve(input) {
  if (input.dataset.ll) return input.dataset.ll.split(',').map(Number);
  if (!input.value.trim()) return here ?? locate();
  const [hit] = await geocode(input.value);
  if (!hit) throw new Error(`Couldn't find "${input.value}"`);
  return [+hit.lat, +hit.lon];
}

// ---------- train & transit directions (Transitous, free community transit router) ----------
// Encoded polyline -> [lat, lon] points. Uses plain arithmetic because precision-7 numbers overflow 32-bit bit ops.
function decodePolyline(str, precision = 5) {
  const f = 10 ** precision, pts = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const k of [0, 1]) {
      let result = 0, shift = 0, b;
      do { b = str.charCodeAt(i++) - 63; result += (b & 31) * 2 ** shift; shift += 5; } while (b >= 32);
      const d = result % 2 ? -(result + 1) / 2 : result / 2;
      if (k) lon += d; else lat += d;
    }
    pts.push([lat / f, lon / f]);
  }
  return pts;
}
console.assert(JSON.stringify(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')) === '[[38.5,-120.2],[40.7,-120.95],[43.252,-126.453]]', 'polyline');

const MODE_ICON = { SUBWAY: '🚇', METRO: '🚇', TRAM: '🚊', BUS: '🚌', COACH: '🚌', FERRY: '⛴️', AERIAL_LIFT: '🚡', FUNICULAR: '🚞' };
// Some feeds send station names in capitals ("NAMBA"); show them as "Namba".
const niceName = s => s && s === s.toUpperCase() && /[A-Z]/.test(s) ? s.toLowerCase().replace(/(^|[\s(\-/])\p{L}/gu, c => c.toUpperCase()) : s || '';
const placeName = p => p.name === 'START' ? 'your start' : p.name === 'END' ? 'your destination' : niceName(p.name);
const clock = (iso, tz) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(tz && { timeZone: tz }) });

// Some feeds give a line an internal number instead of its name; then look the line up in Wikidata by its official
// colour, choosing the line run by the train's operator (one colour can belong to several lines).
const lineNameCache = new Map();
function lineName(leg) {
  const short = leg.routeShortName;
  const bus = ['BUS', 'COACH'].includes(leg.mode);
  if (short && !/^\d{5,}$/.test(short)) return short.length <= (bus ? 5 : 3) ? `${bus ? 'Bus' : 'Line'} ${short}` : short;
  if (leg.routeLongName) return leg.routeLongName;
  const fallback = leg.agencyName || 'Line';
  const color = (leg.routeColor || '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(color)) return fallback;
  const want = lang && /^[a-z]{2}$/.test(lang) ? lang : 'en';
  const key = `line:${color}@${fallback}@${want}`;
  const saved = localStorage.getItem(key);
  if (saved) return saved;
  if (!lineNameCache.has(key)) lineNameCache.set(key, (async () => {
    const q = `SELECT ?line ?name ?en ?op WHERE { ?line wdt:P465 ?c. FILTER(UCASE(?c) = "${color}")
      OPTIONAL { ?line wdt:P137|wdt:P127 ?o. ?o rdfs:label ?op. }
      OPTIONAL { ?line rdfs:label ?name FILTER(LANG(?name) = "${want}") }
      OPTIONAL { ?line rdfs:label ?en FILTER(LANG(?en) = "en") } } LIMIT 300`;
    const j = await (await fetch('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(q))).json();
    const lines = new Map(), byOperator = new Set();
    for (const b of j.results.bindings) {
      const name = b.name?.value || b.en?.value;
      if (!name) continue;
      lines.set(b.line.value, name);
      if (b.op?.value.toLowerCase() === fallback.toLowerCase()) byOperator.add(b.line.value);
    }
    const pick = byOperator.size === 1 ? [...byOperator][0] : lines.size === 1 ? [...lines.keys()][0] : null;
    if (!pick) return fallback;
    localStorage.setItem(key, lines.get(pick)); // remember, so each line is only looked up once
    return lines.get(pick);
  })().catch(() => fallback));
  return lineNameCache.get(key);
}

// Directions modes served by the transit router, and which vehicles each may use ('' = any).
const TRANSIT_MODES = { transit: '', train: 'RAIL,SUBWAY,TRAM,FUNICULAR', bus: 'BUS' };

async function transitRoute(a, b, mine, mode) {
  const language = lang && lang !== 'local' ? lang : navigator.language.slice(0, 2);
  const only = TRANSIT_MODES[mode] ? `&transitModes=${TRANSIT_MODES[mode]}` : '';
  const r = await fetch(`https://api.transitous.org/api/v5/plan?fromPlace=${a[0]},${a[1]}&toPlace=${b[0]},${b[1]}&numItineraries=3&language=${language}${only}`);
  if (!r.ok) throw new Error('The route service is busy, try again in a moment');
  // Drop routes slower than walking there (e.g. a long-distance bus detour when a city's buses aren't in the data).
  const walkSecs = Math.max(L.latLng(a).distanceTo(b) * 1.3 / 1.25, 1200);
  const its = ((await r.json()).itineraries ?? []).filter(i => i.duration <= walkSecs);
  if (mine !== routeSeq) return;
  const what = { transit: 'train or transit', train: 'train', bus: 'bus' }[mode];
  if (!its.length) throw new Error(`No useful ${what} route found between these places (the timetable data may not cover this area)`);
  // Earliest arrival, then fewest changes.
  const it = [...its].sort((x, y) => Date.parse(x.endTime) - Date.parse(y.endTime) || x.transfers - y.transfers)[0];
  const transitLegs = it.legs.filter(l => !['WALK', 'BIKE', 'CAR'].includes(l.mode));
  // Line names that need a (sometimes slow) lookup are shown as the operator first and filled in when they arrive.
  const names = transitLegs.map(lineName);

  routeLayer.clearLayers();
  const bounds = L.latLngBounds([a, b]);
  const items = [];
  for (const leg of it.legs) {
    const t = transitLegs.indexOf(leg);
    // Train legs are drawn through their stations: some feeds' track shapes contain stray branches.
    const pts = t < 0 ? decodePolyline(leg.legGeometry.points, leg.legGeometry.precision)
      : [leg.from, ...(leg.intermediateStops ?? []), leg.to].map(s => [s.lat, s.lon]);
    pts.forEach(p => bounds.extend(p));
    if (t < 0) {
      L.polyline(pts, { color: '#5f6368', weight: 4, dashArray: '4 8' }).addTo(routeLayer);
      if (leg.duration >= 60) items.push(`<li>🚶 Walk ${fmtTime(leg.duration)}${leg.distance ? ` (${fmtDist(leg.distance)})` : ''} to <b>${esc(placeName(leg.to))}</b></li>`);
      continue;
    }
    const color = '#' + (leg.routeColor || '1a73e8'), text = '#' + (leg.routeTextColor || 'ffffff');
    L.polyline(pts, { color, weight: 7 }).addTo(routeLayer);
    for (const s of [leg.from, leg.to]) L.circleMarker([s.lat, s.lon], { radius: 6, color, fillColor: '#fff', fillOpacity: 1, weight: 3 }).bindTooltip(niceName(s.name)).addTo(routeLayer);
    const stops = leg.intermediateStops ?? [], rides = stops.length + 1;
    const platform = leg.from.track ? `, platform ${esc(leg.from.track)}` : '';
    items.push(`<li style="border-color:${color}">
      <span class="line" style="background:${color};color:${text}">${MODE_ICON[leg.mode] ?? '🚆'} <span data-line="${t}">${esc(typeof names[t] === 'string' ? names[t] : leg.agencyName || 'Line')}</span></span>
      ${leg.headsign ? `toward ${esc(niceName(leg.headsign))}` : ''}
      <br>Get on at <b>${esc(niceName(leg.from.name))}</b>${platform} · ${clock(leg.startTime, leg.from.tz)}
      <details><summary>Ride ${rides} stop${rides === 1 ? '' : 's'} (${fmtTime(leg.duration)})</summary>
        <ol>${stops.map(s => `<li>${esc(niceName(s.name))}</li>`).join('')}<li><b>${esc(niceName(leg.to.name))}</b></li></ol></details>
      Get off at <b>${esc(niceName(leg.to.name))}</b> · ${clock(leg.endTime, leg.to.tz)}</li>`);
  }
  L.marker(a).addTo(routeLayer); L.marker(b).addTo(routeLayer);
  map.fitBounds(bounds, { padding: [40, 40] });
  const changes = it.transfers === 0 ? 'no changes' : `${it.transfers} change${it.transfers === 1 ? '' : 's'}`;
  $('route').innerHTML = `<p><b>${fmtTime(it.duration)}</b> · ${changes} · leave ${clock(it.startTime, it.legs[0].from.tz)}, arrive ${clock(it.endTime, it.legs.at(-1).to.tz)}</p>` +
    `<ul class="legs">${items.join('')}</ul><p class="hint">Times are from published timetables. Route data: Transitous.</p>`;
  status('');
  names.forEach((n, t) => typeof n !== 'string' && n.then(name => {
    const el = mine === routeSeq && $('route').querySelector(`[data-line="${t}"]`);
    if (el) el.textContent = name;
  }));
}

let routeSeq = 0; // bumped by Close so a route still loading is dropped
async function route() {
  const mine = ++routeSeq;
  status('Finding route…');
  const [a, b] = await Promise.all([resolve($('from')), resolve($('to'))]);
  if (TRANSIT_MODES[$('mode').value] !== undefined) return transitRoute(a, b, mine, $('mode').value);
  const url = `https://routing.openstreetmap.de/routed-${$('mode').value}/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson&steps=true`;
  const j = await (await fetch(url)).json();
  if (mine !== routeSeq) return;
  if (j.code !== 'Ok') throw new Error('No route found');
  const r = j.routes[0];
  routeLayer.clearLayers();
  const line = L.geoJSON(r.geometry, { style: { color: '#1a73e8', weight: 6 } }).addTo(routeLayer);
  L.marker(a).addTo(routeLayer); L.marker(b).addTo(routeLayer);
  map.fitBounds(line.getBounds(), { padding: [40, 40] });
  $('route').innerHTML = `<p><b>${fmtTime(r.duration)}</b> · ${fmtDist(r.distance)}</p><ol>` +
    r.legs[0].steps.map(s => `<li>${esc(stepText(s))} <small>${s.distance ? fmtDist(s.distance) : ''}</small></li>`).join('') + '</ol>';
  status('');
}
$('dirForm').onsubmit = e => { e.preventDefault(); run(route); };
$('clearRoute').onclick = () => {
  routeSeq++;
  routeLayer.clearLayers();
  $('route').innerHTML = '';
  $('to').value = '';
  delete $('to').dataset.ll;
  $('dirBox').open = false;
  status('');
};
$('from').oninput = $('to').oninput = e => delete e.target.dataset.ll;

document.addEventListener('click', e => {
  const b = e.target.closest('.dirHere');
  if (!b) return;
  $('to').value = b.dataset.name;
  $('to').dataset.ll = b.dataset.ll;
  $('dirBox').open = true;
  map.closePopup();
  run(route);
});

// ---------- bathrooms & ATMs (OpenStreetMap via Overpass) ----------
// The main Overpass server is often overloaded; the mail.ru copy of it answers when it doesn't.
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
async function overpass(query, signal) {
  let r;
  for (const url of OVERPASS) {
    r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query), signal })
      .catch(e => { if (e.name === 'AbortError') throw e; return null; });
    if (r?.ok) return r;
  }
  return r ?? new Response(null, { status: 503 });
}
const POI = {
  toilets: { q: 'nwr[amenity=toilets];', icon: '🚻', label: 'Bathroom', color: '#1a73e8' },
  atm: { q: 'nwr[amenity=atm];nwr[amenity=bank][atm=yes];', icon: '🏧', label: 'ATM', color: '#188038' },
};
const details = t => [['Hours', t.opening_hours], ['Fee', t.fee], ['Wheelchair', t.wheelchair], ['Access', t.access],
  ['Changing table', t.changing_table], ['Operator', t.operator], ['Brand', t.brand]]
  .filter(([, v]) => v).map(([k, v]) => `${k}: ${esc(v)}`).join('<br>');

async function loadPoi(type) {
  const p = POI[type];
  p.layer ??= L.layerGroup().addTo(map);
  if (map.getZoom() < 13) return status(`Zoom in to see ${p.label}s`);
  p.ctrl?.abort();
  p.ctrl = new AbortController();
  const b = map.getBounds();
  const query = `[out:json][timeout:25][bbox:${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}];(${p.q});out center tags 300;`;
  status(`Loading ${p.label}s…`);
  const r = await overpass(query, p.ctrl.signal);
  if (!r.ok) throw new Error(`${p.label} data is busy, try again in a moment`);
  const j = await r.json();
  p.layer.clearLayers();
  for (const el of j.elements) {
    const ll = el.center ? [el.center.lat, el.center.lon] : [el.lat, el.lon];
    const t = el.tags || {};
    L.marker(ll, { icon: L.divIcon({ className: 'pin', html: `<span style="background:${p.color}"><i>${p.icon}</i></span>`,
      iconSize: [36, 44], iconAnchor: [18, 41], popupAnchor: [0, -40] }), title: t.name || p.label })
      .bindPopup(popupHtml(t.name || t.operator || p.label, ll, details(t))).addTo(p.layer);
  }
  status(`${j.elements.length} ${p.label}${j.elements.length === 1 ? '' : 's'} in view`);
}

document.querySelectorAll('[data-poi]').forEach(btn => btn.onclick = () => {
  const p = POI[btn.dataset.poi], on = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', on);
  p.active = on;
  if (on) run(() => loadPoi(btn.dataset.poi));
  else { p.ctrl?.abort(); p.layer?.clearLayers(); status(''); }
});
map.on('moveend', () => Object.keys(POI).forEach(k => POI[k].active && run(() => loadPoi(k))));

// ---------- place types: restaurants, shopping, things to do… (from the map's own data, so it's instant) ----------
const CATS = {
  food: { label: 'Restaurants', icon: '🍴', color: '#e8710a', classes: ['restaurant', 'fast_food'], osm: 'nwr[amenity~"^(restaurant|fast_food)$"]',
    words: 'restaurants?|food|places to eat|eat|dinner|lunch|breakfast' },
  coffee: { label: 'Coffee', icon: '☕', color: '#e8710a', classes: ['cafe', 'bakery', 'ice_cream'], osm: 'nwr[amenity~"^(cafe|ice_cream)$"];nwr[shop=bakery]', words: 'coffee|caf[eé]s?|bakery|bakeries' },
  sights: { label: 'Things to do', icon: '📸', color: '#12b5cb',
    classes: ['attraction', 'museum', 'monument', 'castle', 'zoo', 'aquarium', 'theatre', 'viewpoint', 'stadium', 'art_gallery'],
    osm: 'nwr[tourism~"^(museum|attraction|zoo|aquarium|gallery)$"];nwr[amenity=theatre]',
    minor: ['artwork', 'gallery', 'art'], // statues, murals and art shops: listed after the real sights
    words: 'sight ?seeing|sights|things to do|attractions?|museums?|landmarks?|tourist spots?' },
  shopping: { label: 'Shopping', icon: '🛍️', color: '#1a73e8', classes: ['shop', 'clothing_store', 'grocery', 'alcohol_shop'], osm: 'nwr[shop]',
    words: 'shop(s|ping)?|stores?|malls?' },
  hotels: { label: 'Hotels', icon: '🛏️', color: '#d01884', classes: ['lodging'], osm: 'nwr[tourism~"^(hotel|hostel|guest_house)$"]', words: 'hotels?|hostels?|places to stay|lodging' },
  bars: { label: 'Bars', icon: '🍸', color: '#9334e6', classes: ['bar', 'beer'], osm: 'nwr[amenity~"^(bar|pub|biergarten)$"]', words: 'bars?|pubs?|drinks|nightlife' },
  parks: { label: 'Parks', icon: '🌳', color: '#188038', classes: ['park', 'garden'], osm: 'nwr[leisure~"^(park|garden)$"]', words: 'parks?|gardens?' },
  gas: { label: 'Gas', icon: '⛽', color: '#5f6368', classes: ['fuel'], osm: 'nwr[amenity=fuel]', words: 'gas( stations?)?|petrol|fuel' },
};
// A typed search is a place type only when the whole search is that, so "Hotel de Ville" still finds the building.
const catFor = q => Object.keys(CATS).find(k =>
  new RegExp(`^(${CATS[k].words})( near me| nearby| around here| near here)?$`, 'i').test(q.trim()));
console.assert(catFor('Restaurants near me') === 'food' && catFor('things to do') === 'sights' && !catFor('Hotel de Ville'), 'catFor');

let cat = null;
const catLayer = L.layerGroup().addTo(map);
let catHits = [];
function showCat() {
  if (!cat) return;
  const c = CATS[cat], b = map.getBounds();
  const from = here && b.contains(here) ? L.latLng(here) : map.getCenter();
  const seen = new Set();
  catHits = [];
  for (const f of gl.querySourceFeatures('openmaptiles', { sourceLayer: 'poi' })) {
    const p = f.properties;
    if (!p.name || !(c.classes.includes(p.class) || c.classes.includes(p.subclass)) || p.subclass === 'charging_station') continue;
    const [lon, lat] = f.geometry.coordinates;
    const key = `${p.name}|${lat.toFixed(4)}|${lon.toFixed(4)}`; // the same place appears in several map tiles
    if (!b.contains([lat, lon]) || seen.has(key)) continue;
    seen.add(key);
    catHits.push({ name: nameOf(p), kind: (p.subclass || p.class).replace(/_/g, ' '), ll: [lat, lon], d: from.distanceTo([lat, lon]) });
  }
  const minor = h => (c.minor ?? []).includes(h.kind) ? 1 : 0;
  catHits = catHits.sort((a, b) => minor(a) - minor(b) || a.d - b.d).slice(0, 40);
  catLayer.clearLayers();
  for (const h of catHits)
    h.marker = L.marker(h.ll, { title: h.name, icon: L.divIcon({ className: 'pin', html: `<span style="background:${c.color}"><i>${c.icon}</i></span>`,
      iconSize: [36, 44], iconAnchor: [18, 41], popupAnchor: [0, -40] }) })
      .bindPopup(popupHtml(h.name, h.ll, esc(h.kind))).addTo(catLayer);
  renderCatList();
  if (catHits.length) run(() => catHours(cat, L.latLngBounds(catHits.map(h => h.ll)).pad(0.05))); // just around the listed places: much faster
  status('');
}
function renderCatList() {
  const c = CATS[cat];
  $('results').innerHTML = `<p class="resHead">${c.icon} ${c.label} in this area · ${catHits.length}</p>` +
    (catHits.length ? catHits.map((h, i) => {
      const st = h.week && openState(h.week);
      return `<div data-hit="${i}"><b>${esc(h.name)}</b><small><span class="kind">${esc(h.kind)}</span> · ${fmtDist(h.d)}` +
        (st ? ` · <span class="${st.open ? 'open' : 'closed'}">${st.text.split(' · ')[0]}</span> · ${st.text.split(' · ')[1] ?? ''}` : '') + '</small></div>';
    }).join('') : '<p class="resHead">Nothing found here. Move the map or zoom out a little.</p>');
}
// Opening hours for the whole list in one request. Best effort: if the service is busy the list just has no hours.
let hoursCtrl;
async function catHours(key, b) {
  hoursCtrl?.abort();
  hoursCtrl = new AbortController();
  const q = `[out:json][timeout:25][bbox:${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}];(${CATS[key].osm.split(';').map(x => x + '[opening_hours][name];').join('')});out center tags 500;`;
  const r = await overpass(q, hoursCtrl.signal).catch(e => { if (e.name === 'AbortError') throw e; return null; });
  if (!r?.ok || cat !== key) return;
  const els = (await r.json()).elements;
  for (const h of catHits) {
    const el = els.find(e => e.tags.name.toLowerCase() === h.name.toLowerCase() ||
      Object.entries(e.tags).some(([k, v]) => k.startsWith('name:') && v.toLowerCase() === h.name.toLowerCase()));
    const ll = el && (el.center ? [el.center.lat, el.center.lon] : [el.lat, el.lon]);
    if (ll && L.latLng(ll).distanceTo(h.ll) < 150) h.week = parseHours(el.tags.opening_hours);
  }
  renderCatList();
}
function setCat(key) {
  cat = key;
  document.querySelectorAll('[data-cat]').forEach(b => b.setAttribute('aria-pressed', b.dataset.cat === key));
  if (!key) { catLayer.clearLayers(); $('results').innerHTML = ''; return; }
  $('q').value = CATS[key].label;
  if (map.getZoom() < 14) { status(`Looking for ${CATS[key].label.toLowerCase()}…`); map.setView(map.getCenter(), 15); }
  else catSoon();
}
// Wait for the map to finish drawing the area, so all of its places are loaded.
const catSoon = () => setTimeout(() => (gl.loaded() ? showCat() : gl.once('idle', showCat)), 50);
document.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => setCat(cat === b.dataset.cat ? null : b.dataset.cat));
// Don't refresh while one of the places is open: that would close its popup.
map.on('moveend', () => cat && !catLayer.getLayers().some(m => m.isPopupOpen()) && catSoon());
$('results').addEventListener('click', e => {
  const h = catHits[e.target.closest('[data-hit]')?.dataset.hit];
  if (h) h.marker.openPopup(); // the popup pans the map to itself
});

// ---------- find location from a video ----------
// Phones write GPS into MP4/MOV metadata as ISO 6709 text, e.g. "+37.3349-122.0090+010.000/".
function parseISO6709(str) {
  const m = str.match(/([+-]\d{2}\.\d{2,})([+-]\d{3}\.\d{2,})/);
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lat, lon] : null;
}
console.assert(String(parseISO6709('\0\x12©xyz\0+37.3349-122.0090+010.000/')) === '37.3349,-122.009', 'iso6709 parse');
console.assert(parseISO6709('no gps here 12.34') === null, 'iso6709 none');

async function gpsFromFile(file) {
  // shortcut: scans only the first/last 8 MB, where the moov metadata box lives; upgrade to a real MP4 box parser if tags get missed
  const chunk = 8 << 20;
  for (const part of [file.slice(0, chunk), file.slice(Math.max(0, file.size - chunk))]) {
    const hit = parseISO6709(new TextDecoder('latin1').decode(await part.arrayBuffer()));
    if (hit) return hit;
  }
  return null;
}

async function grabFrames(file, n = 4) {
  const v = document.createElement('video');
  v.muted = true;
  v.src = URL.createObjectURL(file);
  try {
    await new Promise((ok, fail) => { v.onloadeddata = ok; v.onerror = () => fail(new Error('Your browser cannot read this video format')); });
    const dur = isFinite(v.duration) ? v.duration : 1;
    const c = document.createElement('canvas');
    const scale = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight));
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    const frames = [];
    for (let i = 0; i < n; i++) {
      v.currentTime = dur * (i + 0.5) / n;
      await new Promise(ok => (v.onseeked = ok));
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      frames.push(c.toDataURL('image/jpeg', 0.8).split(',')[1]);
    }
    return frames;
  } finally { URL.revokeObjectURL(v.src); }
}

const HELPER = 'http://127.0.0.1:8765';
async function fetchLink(url) {
  vidOut('Downloading the video through the helper on your PC…');
  let r;
  try {
    r = await fetch(HELPER + '/fetch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  } catch {
    throw new Error('The link helper isn\'t running. Double-click start-helper.bat on your PC, or upload the video file instead.');
  }
  if (!r.ok) throw new Error(await r.text() || 'Download failed');
  const caption = decodeURIComponent(r.headers.get('x-caption') || '');
  if (caption && !$('caption').value.trim()) $('caption').value = caption;
  return new File([await r.blob()], 'video', { type: r.headers.get('content-type') || 'video/mp4' });
}

// AI runs through Claude logged in on the user's PC (via the helper), so no API key is needed.
async function askHelperAI(frames, caption) {
  let r;
  try {
    r = await fetch(HELPER + '/locate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ frames, caption }) });
  } catch {
    return null; // helper not running (e.g. on a phone)
  }
  if (!r.ok) throw new Error(await r.text() || 'AI lookup failed');
  return r.json();
}

// Free fallback: search the place named in the caption ("📍 Name" tag first, else a short caption).
async function captionSearch(caption) {
  const tag = caption.match(/📍\s*([^\n#@]{3,80})/u)?.[1].trim();
  const q = tag || (caption.length <= 60 ? caption : '');
  if (!q) return null;
  const [hit] = await geocode(q);
  return hit && { place: hit.display_name, lat: +hit.lat, lon: +hit.lon, why: `Best match for "${q}" from the caption` };
}

const vidOut = html => ($('vidOut').innerHTML = html);

function showFound(ll, name, note, photos = []) {
  // Photos of the place that the AI matched against the video, so the user can compare too.
  const pics = photos.length ? '<p class="hint">Photos of this place that matched the video:</p><div class="photos">' +
    photos.map(u => `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="Matched photo" referrerpolicy="no-referrer" loading="lazy"></a>`).join('') + '</div>' : '';
  searchLayer.clearLayers();
  L.marker(ll).bindPopup(popupHtml(name, ll, esc(note) + pics)).addTo(searchLayer).openPopup();
  map.flyTo(ll, 16);
  vidOut(`<p>📍 <b>${esc(name)}</b><br><small>${esc(note)}</small></p>${pics}`);
}

$('vidGo').onclick = () => (async () => {
  const link = $('link').value.trim();
  const file = link ? await fetchLink(link) : $('vid').files[0];
  if (!file) throw new Error('Paste a link or choose a video first');
  vidOut('Checking the video for a GPS tag…');
  const gps = await gpsFromFile(file);
  if (gps) return showFound(gps, 'Where this video was recorded', 'Exact GPS location saved by the camera');
  const caption = $('caption').value.trim();
  vidOut('No GPS tag. Asking AI to recognise the place (searches the web and compares photos, can take 1–3 minutes)…');
  let g = null, aiError = '';
  try { g = await askHelperAI(await grabFrames(file, 8), caption); } catch (e) { aiError = e.message; }
  if (g && g.confidence !== 'none' && isFinite(g.lat) && isFinite(g.lon))
    return showFound([g.lat, g.lon], g.place, `AI guess, ${g.confidence} confidence: ${g.why}`, g.matched_photos || []);
  const c = caption && await captionSearch(caption);
  if (c) return showFound([c.lat, c.lon], c.place, c.why);
  vidOut(g ? `Couldn't place this video. ${esc(g.why)}` : aiError ? '⚠️ ' + esc(aiError)
    : 'No GPS tag, and the AI needs the helper running on your PC (start-helper.bat). You can also type the place name into the caption box.');
})().catch(e => vidOut('⚠️ ' + esc(e.message)));

// ---------- panels: menu, directions and video open one at a time under the search bar ----------
const panels = ['menu', 'dirBox', 'vidBox', 'savedBox'];
function showPanel(id) {
  for (const p of panels) {
    const on = p === id && (p === 'menu' ? $(p).hidden : !$(p).open);
    if (p === 'menu') $(p).hidden = !on; else $(p).open = on;
  }
  $('menuBtn').setAttribute('aria-expanded', !$('menu').hidden);
}
$('menuBtn').onclick = () => showPanel('menu');
$('dirBtn').onclick = () => { showPanel('dirBox'); if ($('dirBox').open) $('to').focus(); };
$('vidBtn').onclick = () => showPanel('vidBox');
document.addEventListener('click', e => {
  const open = e.target.closest('[data-open]'), close = e.target.closest('[data-close]');
  if (open) showPanel(open.dataset.open);
  if (close) $(close.dataset.close).open = false;
});
$('q').addEventListener('input', () => { if (!$('q').value) { $('results').innerHTML = ''; if (cat) setCat(null); } });

// ---------- travel mode icons (Drive / Transit / Walk / Bike), like Google's ----------
document.querySelector('#dirForm').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]');
  if (!b) return;
  const mode = b.dataset.mode, transit = TRANSIT_MODES[mode] !== undefined;
  $('mode').value = mode;
  document.querySelectorAll('.modes [data-mode]').forEach(x =>
    x.setAttribute('aria-checked', x.dataset.mode === mode || (transit && x.dataset.mode === 'transit')));
  document.querySelectorAll('.submodes [data-mode]').forEach(x => x.setAttribute('aria-pressed', x.dataset.mode === mode));
  document.querySelector('.submodes').hidden = !transit;
  if ($('to').value && $('route').innerHTML) run(route); // a route is showing: switch it straight away
});
// Mouse wheel scrolls the chip row sideways on computers.
document.querySelector('.chips').addEventListener('wheel', e => {
  if (!e.deltaY) return;
  e.preventDefault();
  e.currentTarget.scrollLeft += e.deltaY;
}, { passive: false });
