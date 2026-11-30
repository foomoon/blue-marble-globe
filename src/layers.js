// Layers control: choose the base map (Blue Marble or Grey), switch terrain on and off (with
// exaggeration) and overlays (borders, states, each built Landsat region, with opacity). Works in production: built
// regions are listed in /tiles/landsat/index.json, which scripts/build_region.py writes.
import * as Cesium from "cesium";
import { heightSource, reliefProvider, terrainProvider } from "./terrain.js";
import { dataFetch, dataUrl, exists, reportingTiles } from "./data.js";
import "./layers.css";

const STORE = "layers";

// Base maps: exactly one is shown. The globe's base colour fills anywhere the tiles don't cover
// (Blue Marble's poles; all of Grey's water, since Grey's tiles are land only).
const BASES = [
  {
    name: "blue-marble",
    title: "Blue Marble",
    detail: "NASA · satellite imagery, 500 m",
    probe: "/tiles/blue-marble/0/0/0.jpg", // exists once built
    build: "npm run fetch:source && npm run build:tiles",
    baseColor: "#0b1a2e",
    atmosphere: true,
  },
  {
    name: "grey",
    relief: true, // flat colour shows no slopes: shade them when terrain is on
    title: "Grey",
    detail: "Natural Earth · land and lakes",
    url: "/tiles/grey/{z}/{x}/{y}.png",
    index: "/tiles/grey/tiles.json",
    probe: "/tiles/grey/tiles.json",
    build: "npm run build:grey",
    maximumLevel: 9,
    baseColor: "#3b3f45",
    atmosphere: false, // the blue atmosphere haze would tint the greys
  },
  // No imagery: a plain dark globe, so only the overlays show (lines use the white style)
  { name: "none", title: "None", detail: "plain globe, overlays only", baseColor: "#1c1f23", atmosphere: false, relief: true },
];

// Global terrain (scripts/build_terrain.py). Real relief is tiny at globe scale, so it's
// exaggerated by default; 1x is true scale.
const TERRAIN = {
  title: "Terrain",
  detail: "NOAA ETOPO 2022 · 450 m",
  url: "/tiles/terrain/{z}/{x}/{y}.webp",
  index: "/tiles/terrain/tiles.json",
  build: "npm run build:terrain",
  source: "NOAA ETOPO 2022",
  exaggeration: 2,
  credit: new Cesium.Credit(
    'Terrain: <a href="https://www.ncei.noaa.gov/products/etopo-global-relief-model" target="_blank" rel="noopener">NOAA NCEI, ETOPO 2022</a>',
    true,
  ),
};

// Line colours per base map: white reads on imagery (and the plain "None" globe), dark grey on
// light-grey land. Each line role shares one material, so switching base map only changes its
// colour value: Cesium updates that in place instead of rebuilding every line's geometry.
const LINE_COLOURS = {
  "blue-marble": {
    border: Cesium.Color.WHITE.withAlpha(0.75),
    state: Cesium.Color.WHITE.withAlpha(0.4),
    coast: Cesium.Color.fromCssColorString("#bfe3ff").withAlpha(0.7), // pale blue-white: reads on both land and sea
  },
  grey: {
    border: Cesium.Color.fromCssColorString("#6b7078"),
    state: Cesium.Color.fromCssColorString("#6b7078").withAlpha(0.5),
    coast: Cesium.Color.fromCssColorString("#8d939b"), // between the land and ocean greys
  },
};

// Major-city points carry their own colours (dots and labels, not polyline materials): white on
// imagery, dark on the light-grey land, each with an opposite outline so it reads on either.
const CITY_COLOURS = {
  "blue-marble": {
    dot: Cesium.Color.WHITE,
    dotOutline: Cesium.Color.fromCssColorString("#0a0e14").withAlpha(0.7),
    label: Cesium.Color.WHITE,
    labelOutline: Cesium.Color.fromCssColorString("#0a0e14").withAlpha(0.85),
  },
  grey: {
    dot: Cesium.Color.fromCssColorString("#3c4148"),
    dotOutline: Cesium.Color.WHITE.withAlpha(0.75),
    label: Cesium.Color.fromCssColorString("#2b2f35"),
    labelOutline: Cesium.Color.WHITE.withAlpha(0.85),
  },
};
const CITY_LAYER = "populated-places";
const CITY_FONT = "600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
// Labels clutter at globe scale, so each one fades with distance: a city's label is sharp when the
// camera is near and gone when it's far, and the dots stay as reference points (dots never fade).
// How far out a label survives is ranked by importance, so zooming out leaves only the biggest
// cities and zooming in brings in progressively smaller ones — instead of a wall of 7,000 names.
const CITY_LABEL_FADE = new Cesium.NearFarScalar(3.0e6, 1.0, 1.2e7, 0.0); // major cities (capitals + top-ranked)
// A non-major city's label fades out by this distance, by population; bigger cities survive farther.
function cityLabelFade(population, major) {
  if (major) return CITY_LABEL_FADE;
  const far =
    population >= 2_000_000 ? 8.0e6 :
    population >= 1_000_000 ? 5.0e6 :
    population >= 500_000 ? 3.0e6 :
    population >= 250_000 ? 2.0e6 :
    population >= 100_000 ? 1.3e6 :
    population >= 50_000 ? 9.0e5 : 6.0e5;
  return new Cesium.NearFarScalar(far * 0.4, 1.0, far, 0.0);
}
// How many cities the overlay shows, from the ~230 reference cities up to all ~7,300. A threshold
// keeps every major city (so small capitals never drop out) and adds everything at or above `min`
// people. Index into this list is stored in the layer's prefs; 0 (major only) is the default.
const CITY_FILTERS = [
  { label: "Major only", major: true },
  { label: "1M+", min: 1_000_000 },
  { label: "500k+", min: 500_000 },
  { label: "250k+", min: 250_000 },
  { label: "100k+", min: 100_000 },
  { label: "50k+", min: 50_000 },
  { label: "All", min: 0 },
];
const cityShown = (f, population, major) => (f.major ? major : major || population >= f.min);

// Vector layers shipped with the app (see scripts/fetch_vectors.py and provenance/vectors.json).
// Listed in this order; drawn bottom to top by `drawOrder`, so state lines sit under country
// borders and the city points sit on top.
const VECTORS = [
  {
    name: "country-borders",
    title: "Country borders",
    detail: "Natural Earth · 1:50m · dashed = disputed",
    url: "/vectors/country-borders.geojson",
    drawOrder: 2,
    style: (props) => (props.kind === "disputed" ? { width: 1.5, role: "disputed" } : { width: 1.25, role: "border" }),
  },
  {
    name: "us-states",
    title: "US states",
    detail: "Natural Earth · 1:50m",
    url: "/vectors/us-states.geojson",
    drawOrder: 1,
    style: () => ({ width: 1, role: "state" }),
  },
  {
    name: "coastlines",
    title: "Coastlines",
    detail: "Natural Earth · 1:50m",
    url: "/vectors/coastlines.geojson",
    drawOrder: 0,
    defaultOn: false, // both base maps already show the coast; this is for emphasis
    style: () => ({ width: 1, role: "coast" }),
  },
  {
    name: CITY_LAYER,
    title: "Cities",
    detail: "Natural Earth · 1:10m · slider sets how many",
    url: "/vectors/populated-places.geojson",
    drawOrder: 3, // on top of the lines
    defaultOn: false, // reference points, shown when wanted
    points: true, // dots + labels, not polylines
    filter: true, // a size slider: major cities only, up to all of them
  },
];
// Tiles a build didn't write (empty, or outside a polygon) get this instead of a request that would 404
const EMPTY_TILE = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });

const load = () => {
  try {
    return JSON.parse(localStorage.getItem(STORE)) ?? {};
  } catch {
    return {};
  }
};
const store = (prefs) => {
  try {
    localStorage.setItem(STORE, JSON.stringify(prefs));
  } catch {}
};

/** A Web Mercator XYZ tile provider; `available` (a Set of "z/x/y") skips tiles that don't exist. */
function tileProvider({ available, ...options }) {
  const provider = new Cesium.UrlTemplateImageryProvider({ tilingScheme: new Cesium.WebMercatorTilingScheme(), ...options });
  provider.errorEvent.addEventListener((e) => (e.retry = false));
  reportingTiles(provider); // each download tells the data source indicator whether the server answered
  if (available) {
    const request = provider.requestImage.bind(provider);
    // Identical tiles (available.same: tile -> its group's representative) are downloaded once and
    // the one image is reused: on Grey that's ~115,000 inland tiles served by 3 downloads
    const shared = new Map(); // representative "z/x/y" -> Promise<image>
    provider.requestImage = (x, y, level, req) => {
      const key = `${level}/${x}/${y}`;
      if (!available.has(key)) return Promise.resolve(EMPTY_TILE);
      const rep = available.same?.get(key);
      if (!rep) return request(x, y, level, req);
      let image = shared.get(rep);
      if (!image) {
        const [rz, rx, ry] = rep.split("/").map(Number);
        image = request(rx, ry, rz, req);
        if (!image) return undefined; // Cesium's request queue is full: it asks again later
        image.catch(() => shared.delete(rep)); // a failed download can be tried again
        shared.set(rep, image);
      }
      return image;
    };
  }
  return provider;
}

/** The imagery provider for a built Landsat region. */
export function regionProvider(region, { url = region.url, available } = {}) {
  return tileProvider({
    url,
    available,
    rectangle: Cesium.Rectangle.fromDegrees(...region.bbox),
    minimumLevel: region.zoom[0],
    maximumLevel: region.zoom[1],
    credit: new Cesium.Credit(region.credit ?? "Landsat imagery courtesy of the U.S. Geological Survey", true),
  });
}

/**
 * The layer for a region, hidden when zoomed out past its minimum zoom (so "zoom 8–12" means
 * what it says). Past the maximum it stays, enlarged: that's still sharper than Blue Marble.
 * Cesium's globe tiles start at 2 across where Web Mercator starts at 1, so globe level L ≈ zoom L+1.
 */
export function regionLayer(region, opts) {
  return new Cesium.ImageryLayer(regionProvider(region, opts), { minimumTerrainLevel: Math.max(0, region.zoom[0] - 1) });
}

async function availability({ tiles_index }) {
  if (!tiles_index) return null; // older builds: request every tile in the bbox
  try {
    const res = await dataFetch(tiles_index);
    if (!res.ok) return null;
    const index = await res.json();
    const set = new Set();
    for (const [z, xs] of Object.entries(index.tiles))
      for (const [x, ys] of Object.entries(xs)) for (const y of ys) set.add(`${z}/${x}/${y}`);
    // Groups of identical tiles (Grey): each copy exists too, and points at its representative
    if (index.same) {
      set.same = new Map();
      for (const [rep, copies] of Object.entries(index.same)) {
        set.same.set(rep, rep);
        for (const [z, xs] of Object.entries(copies))
          for (const [x, ys] of Object.entries(xs)) for (const y of ys) {
            set.add(`${z}/${x}/${y}`);
            set.same.set(`${z}/${x}/${y}`, rep);
          }
      }
    }
    return set;
  } catch {
    return null;
  }
}

export function mountLayers(viewer, baseLayer, { blueMarbleProbe } = {}) {
  // Blue Marble's built check follows the format main.js chose (JPEG or WebP)
  if (blueMarbleProbe) BASES.find((b) => b.name === "blue-marble").probe = blueMarbleProbe;
  const prefs = load();
  const regions = new Map(); // name -> { region, layer }
  const suspended = new Set(); // regions hidden while the studio rebuilds them
  const vectorSources = new Map(); // name -> GeoJsonDataSource
  const baseLayers = new Map([["blue-marble", baseLayer]]); // name -> ImageryLayer, once loaded
  // One shared material per line role; restyling just changes their colours
  const palette = () => LINE_COLOURS[currentBaseLines()] ?? LINE_COLOURS["blue-marble"];
  const cityColours = () => CITY_COLOURS[currentBaseLines()] ?? CITY_COLOURS["blue-marble"];
  const currentBaseLines = () => (LINE_COLOURS[currentBase] ? currentBase : "blue-marble");
  let materials = null;
  let cityPalette = null; // which base's colours the city dots/labels currently use
  // Which CITY_FILTERS stop is in force (how many cities are shown); remembered in the layer's prefs
  let cityFilterIndex = Math.min(Math.max(prefs[CITY_LAYER]?.filter ?? 0, 0), CITY_FILTERS.length - 1);
  let cityShownCount = null; // how many cities the current filter shows (null until the layer loads)
  const materialFor = (role) => {
    if (!materials) {
      const c = palette();
      materials = {
        border: new Cesium.ColorMaterialProperty(c.border),
        disputed: new Cesium.PolylineDashMaterialProperty({ color: c.border, dashLength: 10 }),
        state: new Cesium.ColorMaterialProperty(c.state),
        coast: new Cesium.ColorMaterialProperty(c.coast),
      };
      materials.palette = currentBaseLines();
    }
    return materials[role];
  };
  const baseBuilt = new Map([["none", true]]); // name -> true / false (not built) / undefined (checking)
  let currentBase = prefs.base ?? "blue-marble";
  const atmosphereDefaults = {
    fadeIn: viewer.scene.globe.lightingFadeInDistance,
    fadeOut: viewer.scene.globe.lightingFadeOutDistance,
  };
  // Hidden until we know its tiles exist: on a fresh clone that avoids a burst of 404s
  baseLayer.show = false;

  const toggle = el("button", "layers-toggle", "Layers");
  toggle.setAttribute("aria-expanded", "false");
  const pop = el("div", "layers-pop");
  pop.hidden = true;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Map layers");
  document.body.append(toggle, pop);

  toggle.addEventListener("click", () => {
    pop.hidden = !pop.hidden;
    toggle.setAttribute("aria-expanded", String(!pop.hidden));
  });
  const close = () => {
    pop.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  };
  document.addEventListener("keydown", (e) => e.key === "Escape" && !pop.hidden && close());
  // Like a menu: clicking anywhere else (the globe, the Guide button) closes it
  document.addEventListener("pointerdown", (e) => {
    if (!pop.hidden && !pop.contains(e.target) && !toggle.contains(e.target)) close();
  });

  const isOn = (name, fallback = true) => prefs[name]?.on ?? fallback;
  const opacity = (name) => prefs[name]?.opacity ?? 1;
  const set = (name, patch) => {
    prefs[name] = { ...prefs[name], ...patch };
    store(prefs);
  };

  // ---- base maps ----
  async function ensureBase(def) {
    if (baseBuilt.get(def.name) === false) return null;
    if (baseLayers.has(def.name)) return baseLayers.get(def.name);
    if (!def.url) return true; // "None": nothing to load
    const available = await availability({ tiles_index: def.index });
    if (!available) {
      baseBuilt.set(def.name, false);
      return null;
    }
    const layer = new Cesium.ImageryLayer(tileProvider({ url: dataUrl(def.url), available, maximumLevel: def.maximumLevel }));
    viewer.imageryLayers.add(layer, 1); // just above Blue Marble, under relief shading, regions and overlays
    baseLayers.set(def.name, layer);
    return layer;
  }

  async function setBase(name) {
    // Use the requested map if it's built, else the first built one; "none" always is
    let def = null;
    for (const candidate of [name, ...BASES.map((b) => b.name)]) {
      const d = BASES.find((b) => b.name === candidate);
      if (d && (await ensureBase(d))) {
        def = d;
        break;
      }
    }
    currentBase = def.name;
    for (const [n, layer] of baseLayers) layer.show = n === currentBase;
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString(def.baseColor);
    // Don't toggle showGroundAtmosphere: that recompiles the globe's shaders, and the vector lines
    // vanish for several seconds. The atmosphere is only drawn between two camera distances, so
    // push those out of reach instead; Blue Marble gets the defaults back.
    const globe = viewer.scene.globe;
    globe.lightingFadeInDistance = def.atmosphere ? atmosphereDefaults.fadeIn : Number.MAX_VALUE;
    globe.lightingFadeOutDistance = def.atmosphere ? atmosphereDefaults.fadeOut : Number.MAX_VALUE;
    restyleVectors();
    updateRelief();
    render();
    updateNotice();
  }

  // Find out which base maps are built (a cheap HEAD request each), without downloading tiles yet
  const basesChecked = Promise.all(
    BASES.filter((b) => b.probe).map(async (b) => {
      try {
        baseBuilt.set(b.name, await exists(b.probe));
      } catch {
        baseBuilt.set(b.name, false);
      }
    }),
  ).then(() => setBase(currentBase));

  // First-run notice: shown when no base map with tiles has been built yet
  const notice = el("div", "first-run");
  notice.hidden = true;
  notice.setAttribute("role", "status");
  notice.innerHTML = `<span>No base map built yet. The globe shows overlays only.</span>
    <button class="first-run-how">How to build it</button><button class="first-run-close" aria-label="Dismiss">×</button>`;
  document.body.append(notice);
  let noticeDismissed = false;
  notice.querySelector(".first-run-how").addEventListener("click", () =>
    document.dispatchEvent(new CustomEvent("guide:open", { detail: { tab: "tiles" } })),
  );
  notice.querySelector(".first-run-close").addEventListener("click", () => {
    noticeDismissed = true;
    updateNotice();
  });
  function updateNotice() {
    const anyBuilt = BASES.some((b) => b.probe && baseBuilt.get(b.name));
    notice.hidden = noticeDismissed || anyBuilt;
  }

  // ---- terrain ----
  // The global terrain, plus each switched-on region's own terrain on top of it (regions first:
  // at each point the first source with data wins). Rebuilt whenever that set changes.
  let terrainBuilt; // true / false (not built) / undefined (checking)
  let terrain = null; // the provider, for the current set of sources
  let heights = null; // its height source
  let terrainKey = null; // which sources it was built from
  let globalSource = null; // loaded once
  let relief = null; // relief shading layer (Grey and None), made on demand
  const flat = new Cesium.EllipsoidTerrainProvider();
  const exaggeration = () => prefs.terrain?.exaggeration ?? TERRAIN.exaggeration;

  async function loadIndex(url) {
    const { zoom, tiles } = await (await dataFetch(url)).json();
    const available = new Set();
    for (const [z, xs] of Object.entries(tiles)) for (const [x, ys] of Object.entries(xs)) for (const y of ys) available.add(`${z}/${x}/${y}`);
    return { zoom, available };
  }

  // Region terrain sources, each loaded once per build
  const regionTerrain = new Map(); // name -> Promise<source | null>
  function regionSource(r) {
    const key = `${r.name}@${r.built_utc}`;
    if (!regionTerrain.has(key)) {
      regionTerrain.set(key, loadIndex(r.terrain.tiles_index).then(
        ({ zoom, available }) => ({
          name: r.name, label: r.terrain.source, url: dataUrl(`${r.terrain.url}?b=${encodeURIComponent(r.built_utc)}`), available,
          minzoom: zoom[0], maxzoom: zoom[1], detail: r.terrain.detail_m, shareInBlue: true, credit: r.terrain.credit,
        }),
        () => null,
      ));
    }
    return regionTerrain.get(key);
  }

  let terrainQueue = Promise.resolve();
  const setTerrain = () => (terrainQueue = terrainQueue.then(applyTerrain, applyTerrain)); // one at a time, in order

  async function applyTerrain() {
    const on = terrainBuilt && isOn("terrain");
    if (on) {
      try {
        if (!globalSource) {
          const { zoom, available } = await loadIndex(TERRAIN.index);
          globalSource = { name: "global", label: TERRAIN.source, url: dataUrl(TERRAIN.url), available, minzoom: 0,
                           maxzoom: zoom[1], detail: 463, shareInBlue: false };
        }
      } catch (err) {
        console.warn("Couldn't load the terrain index:", err);
        terrainBuilt = false;
        render();
        return;
      }
      const active = [...regions.values()]
        .filter((e) => e.region.terrain && isOn(e.region.name) && !suspended.has(e.region.name))
        .sort((a, b) => a.region.name.localeCompare(b.region.name));
      const sources = (await Promise.all(active.map((e) => regionSource(e.region)))).filter(Boolean);
      const key = sources.map((src) => src.url).join("|");
      if (!terrain || key !== terrainKey) {
        heights = heightSource([...sources, globalSource]);
        const credits = [TERRAIN.credit.html, ...new Set(sources.map((src) => src.credit.replace(/^Terrain: /, "")))];
        terrain = terrainProvider(heights, { credit: new Cesium.Credit(credits.join("; "), true) });
        terrainKey = key;
        if (relief) {
          viewer.imageryLayers.remove(relief); // shaded from the old heights
          relief = null;
        }
      }
    }
    const want = on ? terrain : flat;
    if (viewer.terrainProvider !== want) viewer.terrainProvider = want;
    viewer.scene.verticalExaggeration = on ? exaggeration() : 1;
    updateRelief();
    document.dispatchEvent(new Event("terrain:changed")); // the readout shows the terrain under the cursor
  }

  function updateRelief() {
    const show = !!terrain && terrainBuilt && isOn("terrain") && !!BASES.find((b) => b.name === currentBase)?.relief;
    if (show && !relief) {
      relief = new Cesium.ImageryLayer(reliefProvider(heights));
      // Just above the base maps, under every region
      const above = Math.max(...[...baseLayers.values()].map((l) => viewer.imageryLayers.indexOf(l)));
      viewer.imageryLayers.add(relief, above + 1);
    }
    if (relief) relief.show = show;
  }

  const terrainChecked = exists(TERRAIN.index)
    .then((ok) => {
      terrainBuilt = ok;
      render();
      return setTerrain();
    });

  /**
   * The terrain under a point, for the readout: which source serves it, its height (true metres,
   * not exaggerated) and how much detail it has there. Null when terrain is off.
   */
  async function terrainAt(lon, lat) {
    if (!(terrain && terrainBuilt && isOn("terrain"))) return null;
    const r = Cesium.Math.toRadians(Math.max(-85.0511, Math.min(85.0511, lat)));
    const uv = [(lon + 180) / 360, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2];
    const h = new Float32Array(1), share = new Float32Array(1), picked = new Int32Array(1);
    const src = heights; // the sources at the time of asking
    await src.sample(30, uv, h, share, picked); // as deep as any source goes
    // Detail: the coarser of the source's own spacing and its tile grid's at this latitude
    const detail = (s) => Math.max(s.detail, (2 * Math.PI * 6378137 * Math.cos(r)) / (256 * 2 ** s.maxzoom));
    const here = src.sources[picked[0]];
    const global = src.sources[src.sources.length - 1];
    let label = here.label, spacing = detail(here);
    if (here.shareInBlue && share[0] < 0.99) {
      if (share[0] <= 0.01) [label, spacing] = [global.label, detail(global)]; // just past the region's outline
      else [label, spacing] = [`${here.label} + ${global.label}`, detail(global)]; // the blend at its edge
    }
    return { source: label, height: h[0], detail: spacing, sea: h[0] < 0.5 };
  }

  function terrainRow() {
    const li = el("li", "layers-row");
    li.innerHTML = `<input type="checkbox" id="layer-terrain"><label for="layer-terrain"><strong></strong><span></span></label>`;
    li.querySelector("strong").textContent = TERRAIN.title;
    li.querySelector("span").textContent = terrainBuilt === false ? `not built yet: ${TERRAIN.build}` : TERRAIN.detail;
    const box = li.querySelector("input");
    box.setAttribute("aria-label", TERRAIN.title);
    box.checked = !!terrainBuilt && isOn("terrain");
    box.disabled = terrainBuilt === false;
    const value = el("span", "layers-value", `${exaggeration()}×`);
    value.title = "Vertical exaggeration";
    const slider = Object.assign(document.createElement("input"), { type: "range", min: 1, max: 5, step: 0.5, value: exaggeration() });
    slider.className = "layers-opacity";
    slider.setAttribute("aria-label", "Terrain exaggeration");
    slider.disabled = !box.checked;
    box.addEventListener("change", () => {
      set("terrain", { on: box.checked });
      slider.disabled = !box.checked;
      setTerrain();
    });
    slider.addEventListener("input", () => {
      set("terrain", { exaggeration: Number(slider.value) });
      value.textContent = `${slider.value}×`;
      viewer.scene.verticalExaggeration = Number(slider.value);
    });
    li.append(value, slider);
    return li;
  }

  function apply(name) {
    const entry = regions.get(name);
    if (!entry?.layer) return;
    const shown = isOn(name) && !suspended.has(name);
    const changed = entry.layer.show !== shown;
    entry.layer.show = shown;
    entry.layer.alpha = opacity(name);
    if (changed && entry.region.terrain) setTerrain(); // its terrain goes with it
  }

  function render() {
    pop.innerHTML = `<div class="layers-head">Layers</div><div class="layers-section">Base map</div>`;
    const bases = el("ul", "layers-list");
    for (const b of BASES) bases.append(baseRow(b));
    pop.append(bases);
    const section = (title) => Object.assign(el("div", "layers-section"), { textContent: title });

    const terrainList = el("ul", "layers-list");
    terrainList.append(terrainRow());
    pop.append(section("Terrain"), terrainList);

    const overlays = el("ul", "layers-list");
    for (const v of VECTORS) overlays.append(row(v, false));
    pop.append(section("Overlays"), overlays);

    const regionList = el("ul", "layers-list");
    const sorted = [...regions.values()].map((e) => e.region).sort((a, b) => a.title.localeCompare(b.title));
    for (const r of sorted) {
      regionList.append(row({ name: r.name, title: r.title, detail: `Landsat · 30 m · shown from zoom ${r.zoom[0]}`, region: r }, true));
    }
    if (!sorted.length) {
      regionList.append(Object.assign(el("li", "layers-empty"), { textContent: "No regions built yet" }));
    }
    pop.append(section("Regions"), regionList);
  }

  function baseRow(b) {
    const li = el("li", "layers-row");
    const id = `base-${b.name}`;
    li.innerHTML = `<input type="radio" name="basemap" id="${id}"><label for="${id}"><strong></strong><span></span></label>`;
    li.querySelector("strong").textContent = b.title;
    const built = baseBuilt.get(b.name);
    li.querySelector("span").textContent = built === false ? `not built yet: ${b.build}` : b.detail;
    const radio = li.querySelector("input");
    radio.setAttribute("aria-label", b.title);
    radio.checked = b.name === currentBase;
    radio.disabled = built === false;
    radio.addEventListener("change", () => {
      prefs.base = b.name;
      store(prefs);
      setBase(b.name);
    });
    return li;
  }

  function row({ name, title, detail, region, defaultOn = true, filter = false }, hasOpacity) {
    const li = el("li", "layers-row");
    const id = `layer-${name}`;
    li.innerHTML = `<input type="checkbox" id="${id}"><label for="${id}"><strong></strong><span></span></label>`;
    li.querySelector("strong").textContent = title;
    li.querySelector("span").textContent = suspended.has(name) ? "rebuilding…" : detail;
    const box = li.querySelector("input");
    box.setAttribute("aria-label", title); // the detail line stays visible but isn't part of the name
    box.checked = isOn(name, defaultOn);
    box.addEventListener("change", () => {
      set(name, { on: box.checked });
      const vector = VECTORS.find((v) => v.name === name);
      if (vector) {
        if (vectorSources.has(name)) vectorSources.get(name).show = box.checked;
        else if (box.checked) addVectorLate(vector); // off by default: load on first use
      }
      else apply(name);
      slider && (slider.disabled = !box.checked);
      cityRange && (cityRange.disabled = !box.checked);
    });
    let slider = null;
    let cityRange = null;
    if (filter) {
      // A size slider: left shows only the ~230 major cities, right shows all ~7,300, by population.
      // The readout shows the threshold and how many cities it shows ("100k+ · 3,089").
      const wrap = el("div", "layers-cityfilter");
      const read = el("span", "layers-cityfilter-value", cityReadoutText());
      cityRange = Object.assign(document.createElement("input"), {
        type: "range", min: 0, max: CITY_FILTERS.length - 1, step: 1, value: cityFilterIndex,
      });
      cityRange.className = "layers-cityfilter-range";
      cityRange.setAttribute("aria-label", "City size filter");
      cityRange.disabled = !box.checked;
      cityRange.addEventListener("input", () => {
        cityFilterIndex = Number(cityRange.value);
        set(name, { filter: cityFilterIndex });
        const ds = vectorSources.get(name);
        if (ds) applyCityFilter(ds); // recounts and refreshes the readout
        else refreshCityReadout(); // not loaded yet: at least show the new threshold label
      });
      wrap.append(cityRange, read);
      li.append(wrap);
    }
    if (hasOpacity) {
      const fly = el("button", "layers-fly", "Go");
      fly.title = `Fly to ${title}`;
      fly.addEventListener("click", () =>
        viewer.camera.flyTo({ destination: Cesium.Rectangle.fromDegrees(...region.bbox), duration: 1.2 }),
      );
      slider = Object.assign(document.createElement("input"), { type: "range", min: 0, max: 1, step: 0.05, value: opacity(name) });
      slider.className = "layers-opacity";
      slider.setAttribute("aria-label", `${title} opacity`);
      slider.disabled = !box.checked;
      slider.addEventListener("input", () => {
        set(name, { opacity: Number(slider.value) });
        apply(name);
      });
      li.append(fly, slider);
    }
    return li;
  }

  /** Re-read the index of built regions and sync the globe's layers with it. */
  async function refresh() {
    let index = [];
    try {
      const res = await dataFetch(`/tiles/landsat/index.json?t=${Date.now()}`);
      if (res.ok) index = (await res.json()).regions ?? [];
    } catch {}
    const names = new Set(index.map((r) => r.name));
    for (const [name, entry] of regions) {
      if (!names.has(name) || entry.region.built_utc !== index.find((r) => r.name === name).built_utc) {
        if (entry.layer) viewer.imageryLayers.remove(entry.layer);
        regions.delete(name);
      }
    }
    for (const r of index) {
      if (regions.has(r.name)) continue;
      const entry = { region: r, layer: null };
      regions.set(r.name, entry);
      const available = await availability(r);
      if (regions.get(r.name) !== entry) continue; // replaced while loading
      // (ImageryLayerCollection.add returns nothing, so keep our own reference to the layer)
      entry.layer = regionLayer(r, { url: dataUrl(`${r.url}?b=${encodeURIComponent(r.built_utc)}`), available });
      viewer.imageryLayers.add(entry.layer);
      apply(r.name);
    }
    render();
    if (terrainBuilt !== undefined) setTerrain(); // a region's terrain may have come, gone or changed
  }

  /** Hide a region's layer while it's being rebuilt (the studio shows a live layer instead). */
  function suspend(name, on) {
    on ? suspended.add(name) : suspended.delete(name);
    apply(name);
    render();
  }

  function styleVector(v, ds) {
    if (v.points) return stylePoints(ds);
    for (const e of ds.entities.values) {
      if (!e.polyline) continue;
      const { width, role } = v.style({ kind: e.properties?.kind?.getValue() });
      e.polyline.width = width;
      e.polyline.material = materialFor(role);
      e.polyline.arcType = Cesium.ArcType.GEODESIC;
      // Draped on the ground, so with terrain on a border follows the ridge it runs along
      // instead of being drawn at sea level (and seen through the mountains)
      e.polyline.clampToGround = true;
    }
  }

  // A populated-places layer: replace GeoJsonDataSource's default pins with a dot and the city's
  // name. Clamped to the ground so they sit on terrain, and occluded by the globe on the far side.
  // Dot size and how far the label survives both scale with importance, so bigger cities stand out
  // and the names come in progressively as you zoom. The size slider (applyCityFilter) decides which
  // are shown at all.
  function stylePoints(ds) {
    const c = cityColours();
    for (const e of ds.entities.values) {
      if (!e.position) continue;
      e.billboard = undefined; // drop the default pin
      const major = e.properties?.major?.getValue() === 1;
      const capital = e.properties?.capital?.getValue() === 1;
      e.cityPop = e.properties?.population?.getValue() ?? 0; // stashed for the filter
      e.cityMajor = major;
      const size = capital ? 6 : major ? 5 : e.cityPop >= 1_000_000 ? 4.5 : e.cityPop >= 250_000 ? 4 : 3.5;
      e.point = new Cesium.PointGraphics({
        pixelSize: size,
        color: c.dot,
        outlineColor: c.dotOutline,
        outlineWidth: 1,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      });
      e.label = new Cesium.LabelGraphics({
        text: e.properties?.name?.getValue() ?? "",
        font: CITY_FONT,
        fillColor: c.label,
        outlineColor: c.labelOutline,
        outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        pixelOffset: new Cesium.Cartesian2(major ? 9 : 7, 0),
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        translucencyByDistance: cityLabelFade(e.cityPop, major),
      });
    }
    cityPalette = currentBaseLines();
    applyCityFilter(ds);
  }

  // Show only the cities the size slider calls for; every major city stays whatever the setting.
  function applyCityFilter(ds) {
    const f = CITY_FILTERS[cityFilterIndex] ?? CITY_FILTERS[0];
    let shown = 0;
    for (const e of ds.entities.values) {
      if (e.cityMajor === undefined) continue;
      e.show = cityShown(f, e.cityPop, e.cityMajor);
      if (e.show) shown++;
    }
    cityShownCount = shown;
    refreshCityReadout();
  }

  // The slider's readout: the size threshold and how many cities it shows, e.g. "100k+ · 3,089"
  const cityReadoutText = () => {
    const label = CITY_FILTERS[cityFilterIndex].label;
    return cityShownCount == null ? label : `${label} · ${cityShownCount.toLocaleString()}`;
  };
  function refreshCityReadout() {
    const read = pop.querySelector(".layers-cityfilter-value");
    if (read) read.textContent = cityReadoutText();
  }

  function restyleVectors() {
    const target = currentBaseLines();
    if (materials && materials.palette !== target) {
      const c = palette();
      materials.border.color = c.border;
      materials.disputed.color = c.border;
      materials.state.color = c.state;
      materials.coast.color = c.coast;
      materials.palette = target;
    }
    // City dots and labels carry their own colours, not the shared polyline materials
    const cities = vectorSources.get(CITY_LAYER);
    if (cities && cityPalette !== target) {
      const c = cityColours();
      for (const e of cities.entities.values) {
        if (e.point) {
          e.point.color = c.dot;
          e.point.outlineColor = c.dotOutline;
        }
        if (e.label) {
          e.label.fillColor = c.label;
          e.label.outlineColor = c.labelOutline;
        }
      }
      cityPalette = target;
    }
  }

  async function loadVector(v) {
    try {
      const ds = await Cesium.GeoJsonDataSource.load(dataUrl(v.url));
      styleVector(v, ds);
      ds.show = isOn(v.name, v.defaultOn ?? true);
      vectorSources.set(v.name, ds);
      return ds;
    } catch (err) {
      console.warn(`Couldn't load ${v.title}:`, err);
    }
  }

  // A layer switched on later slots into its place in the draw order
  async function addVectorLate(v) {
    const ds = await loadVector(v);
    if (!ds) return;
    await viewer.dataSources.add(ds);
    for (const other of [...VECTORS].sort((a, b) => b.drawOrder - a.drawOrder)) {
      if (other.drawOrder > v.drawOrder && vectorSources.has(other.name)) viewer.dataSources.raiseToTop(vectorSources.get(other.name));
    }
  }

  render();
  // Load the layers that are on, in parallel, then add bottom-to-top so the draw order is fixed
  // whatever finishes first. Layers that are off load when first switched on.
  const startOn = VECTORS.filter((v) => isOn(v.name, v.defaultOn ?? true));
  const vectorsReady = Promise.all(startOn.map(loadVector)).then(async (sources) => {
    const order = startOn.map((v, i) => [v.drawOrder, sources[i]]).sort((a, b) => a[0] - b[0]);
    for (const [, ds] of order) if (ds) await viewer.dataSources.add(ds);
  });
  const ready = Promise.all([refresh(), vectorsReady, basesChecked, terrainChecked]);
  return { refresh, suspend, ready, terrainAt };
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}
