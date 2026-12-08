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
const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagery © Esri' });
L.control.layers({ Map: streets, Satellite: satellite }, null, { position: 'bottomright' }).addTo(map);
L.control.scale({ position: 'bottomleft' }).addTo(map);

const searchLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const meMarker = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
let here = null;

const popupHtml = (name, ll, extra = '') =>
  `<b>${esc(name)}</b>${extra ? '<br>' + extra : ''}<br><button class="dirHere" data-ll="${ll}" data-name="${esc(name)}">Directions</button>`;

function locate() {
  return new Promise((ok, fail) => navigator.geolocation.getCurrentPosition(p => {
    here = [p.coords.latitude, p.coords.longitude];
    meMarker.setLatLng(here).addTo(map);
    ok(here);
  }, e => fail(new Error('Location unavailable: ' + e.message)), { enableHighAccuracy: true, timeout: 10000 }));
}
locate().then(ll => map.setView(ll, 15)).catch(() => {});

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
  if (gl.isStyleLoaded()) applyLang();
};
const langParam = () => lang && lang !== 'local' ? `&accept-language=${lang}` : '';

// Click a place name on the map to get its details and directions.
map.on('click', e => {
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
const norm = s => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');

async function placeInfoHtml(name, [lat, lon]) {
  const coord = `${lat}|${lon}`;
  const [wiki, commons] = await Promise.all([
    wikiApi(`${lang && lang !== 'local' ? lang : 'en'}.wikipedia.org`, { action: 'query', generator: 'geosearch',
      ggscoord: coord, ggsradius: 10000, ggslimit: 20, prop: 'extracts|pageimages|info', inprop: 'url',
      exintro: 1, explaintext: 1, exsentences: 3, exlimit: 20, piprop: 'thumbnail', pithumbsize: 400 }).catch(() => ({})),
    wikiApi('commons.wikimedia.org', { action: 'query', generator: 'geosearch', ggsnamespace: 6,
      ggscoord: coord, ggsradius: 150, ggslimit: 6, prop: 'imageinfo', iiprop: 'url', iiurlwidth: 300 }).catch(() => ({})),
  ]);
  // Only trust an article whose title matches the place name; nearby articles about other things would mislead.
  const n = norm(name);
  const page = n.length >= 3 && Object.values(wiki.query?.pages ?? {})
    .filter(p => p.extract && (norm(p.title).includes(n) || n.includes(norm(p.title))))
    .sort((a, b) => a.index - b.index)[0];
  const photos = Object.values(commons.query?.pages ?? {})
    .filter(p => /\.(jpe?g|png|webp)$/i.test(p.title) && p.imageinfo?.[0]?.thumburl).map(p => p.imageinfo[0]);
  return (page ? (page.thumbnail ? `<img class="hero" src="${esc(page.thumbnail.source)}" alt="">` : '') +
      `<p class="desc">${esc(page.extract)} <a href="${esc(page.fullurl)}" target="_blank" rel="noopener">Wikipedia</a></p>` : '') +
    (photos.length ? `<div class="photos">${photos.map(i => `<a href="${esc(i.descriptionurl)}" target="_blank" rel="noopener"><img src="${esc(i.thumburl)}" alt="Photo taken nearby" loading="lazy"></a>`).join('')}</div>` : '');
}

const infoCache = new WeakMap();
map.on('popupopen', async ({ popup }) => {
  if (infoCache.has(popup)) return;
  const base = popup.getContent();
  const btn = popup.getElement()?.querySelector('.dirHere');
  if (typeof base !== 'string' || !btn) return;
  infoCache.set(popup, '');
  const info = await placeInfoHtml(btn.dataset.name, btn.dataset.ll.split(',').map(Number)).catch(() => '');
  if (info) popup.setContent(base.replace('<button class="dirHere"', info + '<button class="dirHere"'));
});

// ---------- directions ----------
const imperial = navigator.language === 'en-US';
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

let routeSeq = 0; // bumped by Close so a route still loading is dropped
async function route() {
  const mine = ++routeSeq;
  status('Finding route…');
  const [a, b] = await Promise.all([resolve($('from')), resolve($('to'))]);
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
const POI = {
  toilets: { q: 'nwr[amenity=toilets];', icon: '🚻', label: 'Bathroom' },
  atm: { q: 'nwr[amenity=atm];nwr[amenity=bank][atm=yes];', icon: '🏧', label: 'ATM' },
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
  const r = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(query), signal: p.ctrl.signal });
  if (!r.ok) throw new Error(`${p.label} data is busy, try again in a moment`);
  const j = await r.json();
  p.layer.clearLayers();
  for (const el of j.elements) {
    const ll = el.center ? [el.center.lat, el.center.lon] : [el.lat, el.lon];
    const t = el.tags || {};
    L.marker(ll, { icon: L.divIcon({ className: 'poi', html: p.icon, iconSize: [28, 28] }), title: t.name || p.label })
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

async function askClaude(frames, caption, apiKey) {
  const { default: Anthropic } = await import('https://esm.sh/@anthropic-ai/sdk');
  // The key is typed by the user and only ever sent to api.anthropic.com.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const res = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: {
        type: 'object', additionalProperties: false, required: ['place', 'lat', 'lon', 'confidence', 'why'],
        properties: { place: { type: 'string' }, lat: { type: 'number' }, lon: { type: 'number' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low', 'none'] }, why: { type: 'string' } } } },
    },
    messages: [{ role: 'user', content: [
      ...frames.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })),
      { type: 'text', text: `These are frames from one video${caption ? `. Its caption/hashtags: "${caption}"` : ''}. ` +
        'Work out where it was filmed from landmarks, signs, shop names, language, architecture, terrain and vegetation. ' +
        'Give the most specific place you can (a venue or street if possible) and its coordinates. Use confidence "none" if you cannot tell.' },
    ] }],
  });
  if (res.stop_reason === 'refusal') throw new Error('The AI declined to analyse this video');
  const text = res.content.find(b => b.type === 'text')?.text;
  if (!text) throw new Error('The AI returned no answer');
  return JSON.parse(text);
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

const vidOut = html => ($('vidOut').innerHTML = html);
$('apiKey').value = localStorage.getItem('apiKey') || '';

function showFound(ll, name, note) {
  searchLayer.clearLayers();
  L.marker(ll).bindPopup(popupHtml(name, ll, esc(note))).addTo(searchLayer).openPopup();
  map.flyTo(ll, 16);
  vidOut(`<p>📍 <b>${esc(name)}</b><br><small>${esc(note)}</small></p>`);
}

$('vidGo').onclick = () => (async () => {
  const link = $('link').value.trim();
  const file = link ? await fetchLink(link) : $('vid').files[0];
  if (!file) throw new Error('Paste a link or choose a video first');
  vidOut('Checking the video for a GPS tag…');
  const gps = await gpsFromFile(file);
  if (gps) return showFound(gps, 'Where this video was recorded', 'Exact GPS location saved by the camera');
  const key = $('apiKey').value.trim();
  if (!key) return vidOut('No GPS tag in this video (TikTok and Instagram remove it). Add an Anthropic API key above to let AI recognise the place.');
  localStorage.setItem('apiKey', key);
  vidOut('No GPS tag. Asking AI to recognise the place…');
  const g = await askClaude(await grabFrames(file), $('caption').value.trim(), key);
  if (g.confidence === 'none' || !isFinite(g.lat) || !isFinite(g.lon)) return vidOut(`Couldn't place this video. ${esc(g.why)}`);
  showFound([g.lat, g.lon], g.place, `AI guess, ${g.confidence} confidence: ${g.why}`);
})().catch(e => vidOut('⚠️ ' + esc(e.message)));
