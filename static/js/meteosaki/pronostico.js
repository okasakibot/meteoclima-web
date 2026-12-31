// static/js/meteosaki/pronostico.js
import { doc, setDoc, getDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { state, auth, db } from './config.js';
import { map } from './mapa.js';

let isForecastMode = false;
let drawMode = 'points'; // 'points' | 'freehand'
let drawLayerGroup = null;
let tempLine = null;
let tempMarkers = [];
let rawPoints = [];
let isDrawingFreehand = false;

// Lista de polígonos de la sesión actual
// Cada item: { id, label, category, color, opacity, visible, model, variable, level, timeTag, latlngs: [[lat,lon], ...] }
let polygons = [];
let polyLayers = new Map();

const CATEGORY_PRESETS = {
    conv_q: { label: 'Convergencia Hum. (Bajos)', color: '#22c55e' },
    hum:    { label: 'Humedad Disponible (Medios)', color: '#38bdf8' },
    div:    { label: 'Divergencia (Altos)', color: '#a855f7' },
    pp:     { label: 'Pronóstico Precipitación', color: '#ef4444' },
    otro:   { label: 'Patrón / Anomalía', color: '#facc15' },
};

// Cursor SVG de lápiz para el modo Pronosticar
const PENCIL_CURSOR = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'><path fill='%23facc15' stroke='%230f172a' stroke-width='1.5' d='M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'/></svg>") 2 22, crosshair`;

// ==========================================
// 1. SIMPLIFICACIÓN Y SUAVIZADO CATMULL-ROM
// ==========================================
function perpDist(pt, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(pt.x - a.x, pt.y - a.y);
    const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq));
    return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function simplifyDP(pts, epsPx = 6) {
    if (pts.length <= 4) return pts;
    let maxD = 0, idx = 0;
    const end = pts.length - 1;
    for (let i = 1; i < end; i++) {
        const d = perpDist(pts[i], pts[0], pts[end]);
        if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > epsPx) {
        const left = simplifyDP(pts.slice(0, idx + 1), epsPx);
        const right = simplifyDP(pts.slice(idx), epsPx);
        return left.slice(0, -1).concat(right);
    }
    return [pts[0], pts[end]];
}

function smoothClosedCatmullRom(latlngs, segmentsPerEdge = 8) {
    const n = latlngs.length;
    if (n < 3) return latlngs;
    const out = [];
    for (let i = 0; i < n; i++) {
        const p0 = latlngs[(i - 1 + n) % n];
        const p1 = latlngs[i];
        const p2 = latlngs[(i + 1) % n];
        const p3 = latlngs[(i + 2) % n];
        for (let j = 0; j < segmentsPerEdge; j++) {
            const t = j / segmentsPerEdge;
            const t2 = t * t, t3 = t2 * t;
            const lat = 0.5 * (
                (2 * p1[0]) +
                (-p0[0] + p2[0]) * t +
                (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
                (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
            );
            const lng = 0.5 * (
                (2 * p1[1]) +
                (-p0[1] + p2[1]) * t +
                (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
                (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
            );
            out.push([Number(lat.toFixed(4)), Number(lng.toFixed(4))]);
        }
    }
    return out;
}

// ==========================================
// 2. RENDERIZADO DE POLÍGONOS Y PANEL
// ==========================================
function ensureLayerGroup() {
    if (!drawLayerGroup) {
        drawLayerGroup = L.layerGroup().addTo(map);
    }
    return drawLayerGroup;
}

function clearTempDrawing() {
    if (tempLine) { map.removeLayer(tempLine); tempLine = null; }
    tempMarkers.forEach((m) => map.removeLayer(m));
    tempMarkers = [];
    rawPoints = [];
    isDrawingFreehand = false;
}

function renderAllPolygons() {
    const group = ensureLayerGroup();
    group.clearLayers();
    polyLayers.clear();

    for (const p of polygons) {
        if (!p.visible) continue;
        const layer = L.polygon(p.latlngs, {
            pane: 'forecastPane',
            color: p.color,
            weight: p.category === 'pp' ? 2.6 : 1.8,
            fillColor: p.color,
            fillOpacity: p.opacity ?? 0.25,
            dashArray: p.category === 'pp' ? null : '5,4',
        });

        layer.bindTooltip(
            `<b>${p.label}</b><br><span style="font-size:10px;">${p.model.toUpperCase()} | ${p.variable} | ${p.level} | ${p.timeTag}</span>`,
            { sticky: true }
        );
        layer.addTo(group);
        polyLayers.set(p.id, layer);
    }
    renderPolygonListUI();
}

function finalizePolygon(pointsLatLng) {
    if (pointsLatLng.length < 3) {
        clearTempDrawing();
        return;
    }

    const catSel = document.getElementById('fcst-category')?.value || 'conv_q';
    const preset = CATEGORY_PRESETS[catSel] || CATEGORY_PRESETS.otro;
    const customLabel = document.getElementById('fcst-label')?.value.trim();
    const color = document.getElementById('fcst-color')?.value || preset.color;

    const smoothed = smoothClosedCatmullRom(pointsLatLng, 8);
    const model = document.getElementById('model-select')?.value || state.activeModel || 'ecmwf';
    const variable = document.getElementById('var-select')?.value || 'none';
    const levelEl = document.getElementById('level-select');
    const level = levelEl?.options[levelEl.selectedIndex]?.text || 'SFC';
    const timeTag = document.getElementById('time-display')?.innerText || '+0h';

    polygons.push({
        id: `p_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        label: customLabel || preset.label,
        category: catSel,
        color,
        opacity: catSel === 'pp' ? 0.35 : 0.22,
        visible: true,
        model,
        variable,
        level,
        timeTag,
        latlngs: smoothed,
    });

    clearTempDrawing();
    renderAllPolygons();
}

// ==========================================
// 3. EVENTOS DE DIBUJO (PUNTOS Y MANO ALZADA)
// ==========================================
function onMapClick(e) {
    if (!isForecastMode || drawMode !== 'points') return;

    // Si ya hay >= 3 puntos y hace clic cerca del primero, cerrar polígono
    if (rawPoints.length >= 3) {
        const firstPx = map.latLngToContainerPoint(rawPoints[0]);
        const curPx = map.latLngToContainerPoint(e.latlng);
        if (firstPx.distanceTo(curPx) < 16) {
            finalizePolygon(rawPoints.map((ll) => [ll.lat, ll.lng]));
            return;
        }
    }

    rawPoints.push(e.latlng);
    const dot = L.circleMarker(e.latlng, {
        radius: rawPoints.length === 1 ? 6 : 4,
        color: rawPoints.length === 1 ? '#facc15' : '#ffffff',
        fillColor: '#0f172a',
        weight: 2,
        fillOpacity: 1,
    }).addTo(map);
    tempMarkers.push(dot);

    if (tempLine) map.removeLayer(tempLine);
    const color = document.getElementById('fcst-color')?.value || '#22c55e';
    tempLine = L.polyline(rawPoints, { color, weight: 2, dashArray: '4,4' }).addTo(map);
}

function onMapDblClick(e) {
    if (!isForecastMode || drawMode !== 'points') return;
    if (rawPoints.length >= 3) {
        L.DomEvent.stopPropagation(e);
        finalizePolygon(rawPoints.map((ll) => [ll.lat, ll.lng]));
    }
}

function onPointerDown(e) {
    if (!isForecastMode || drawMode !== 'freehand') return;
    if (e.target.closest('#fcst-panel')) return;
    isDrawingFreehand = true;
    rawPoints = [];
    map.dragging.disable();
    const ll = map.mouseEventToLatLng(e);
    rawPoints.push(ll);
    const color = document.getElementById('fcst-color')?.value || '#22c55e';
    tempLine = L.polyline(rawPoints, { color, weight: 2.2 }).addTo(map);
}

function onPointerMove(e) {
    if (!isForecastMode || drawMode !== 'freehand' || !isDrawingFreehand) return;
    const ll = map.mouseEventToLatLng(e);
    rawPoints.push(ll);
    tempLine?.setLatLngs(rawPoints);
}

function onPointerUp() {
    if (!isForecastMode || drawMode !== 'freehand' || !isDrawingFreehand) return;
    isDrawingFreehand = false;
    map.dragging.enable();

    if (rawPoints.length >= 6) {
        const pxPts = rawPoints.map((ll) => map.latLngToContainerPoint(ll));
        const simplified = simplifyDP(pxPts, 7);
        const latlngs = simplified.map((p) => {
            const ll = map.containerPointToLatLng(p);
            return [ll.lat, ll.lng];
        });
        finalizePolygon(latlngs);
    } else {
        clearTempDrawing();
    }
}

// ==========================================
// 4. GUARDADO Y CARGA EN FIRESTORE (POR USUARIO)
// ==========================================
function getUserDocRef() {
    const uid = auth.currentUser?.uid;
    if (!uid) return null;
    return doc(db, 'pronosticos_usuario', uid);
}

export async function saveForecastToCloud() {
    const ref = getUserDocRef();
    const statusEl = document.getElementById('fcst-status');
    if (!ref) {
        if (statusEl) statusEl.innerText = '⚠️ Inicia sesión para guardar.';
        return;
    }

    // Firestore no admite arrays anidados [[lat, lon]], serializamos como JSON string compacto
    const payload = {
        updated_utc: new Date().toISOString(),
        corrida_base: state.fechaActual || '',
        polygons_json: JSON.stringify(polygons),
    };

    const sizeKb = (payload.polygons_json.length / 1024).toFixed(1);
    try {
        if (statusEl) statusEl.innerText = `Guardando (${sizeKb} KB)...`;
        await setDoc(ref, payload, { merge: true });
        if (statusEl) statusEl.innerText = `✅ Guardado en la nube (${sizeKb} KB)`;
    } catch (err) {
        console.error('Error guardando pronóstico:', err);
        if (statusEl) statusEl.innerText = '❌ Error al guardar.';
    }
}

export async function loadForecastFromCloud() {
    const ref = getUserDocRef();
    const statusEl = document.getElementById('fcst-status');
    if (!ref) return;

    try {
        const snap = await getDoc(ref);
        if (!snap.exists()) return;
        const data = snap.data();
        if (data.polygons_json) {
            polygons = JSON.parse(data.polygons_json);
            renderAllPolygons();
            if (statusEl) statusEl.innerText = `📂 Cargados ${polygons.length} polígonos`;
        }
    } catch (err) {
        console.warn('No se pudieron cargar polígonos guardados:', err);
    }
}

// ==========================================
// 5. UI Y ACTIVACIÓN DEL MODO PRONOSTICAR
// ==========================================
function renderPolygonListUI() {
    const list = document.getElementById('fcst-poly-list');
    if (!list) return;
    if (!polygons.length) {
        list.innerHTML = `<div class="text-[10px] text-slate-400 text-center py-2">Sin polígonos aún.</div>`;
        return;
    }

    list.innerHTML = '';
    polygons.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between gap-1.5 bg-slate-800/90 px-2 py-1 rounded border border-slate-700 text-[10px]';
        row.innerHTML = `
            <label class="flex items-center gap-1.5 min-w-0 flex-1 cursor-pointer">
                <input type="checkbox" class="fcst-vis accent-emerald-500" ${p.visible ? 'checked' : ''}>
                <span style="width:10px; height:10px; border-radius:2px; background:${p.color}; display:inline-block; flex-shrink:0;"></span>
                <span class="truncate text-slate-100" title="${p.label} (${p.level} ${p.timeTag})">${p.label}</span>
            </label>
            <span class="text-slate-400 shrink-0">${p.level}</span>
            <button type="button" class="fcst-del text-red-400 hover:text-red-300 font-bold px-1" title="Eliminar">&times;</button>
        `;
        row.querySelector('.fcst-vis')?.addEventListener('change', (e) => {
            polygons[idx].visible = e.target.checked;
            renderAllPolygons();
        });
        row.querySelector('.fcst-del')?.addEventListener('click', () => {
            polygons.splice(idx, 1);
            renderAllPolygons();
        });
        list.appendChild(row);
    });
}

function setForecastMode(active) {
    isForecastMode = active;
    const panel = document.getElementById('fcst-panel');
    const btn = document.getElementById('btn-forecast-mode');
    const container = map.getContainer();

    panel?.classList.toggle('hidden', !active);
    if (btn) {
        btn.innerText = active ? '✏️ Pronosticando' : '✏️ Pronosticar';
        btn.className = active
            ? 'px-2 py-0.5 bg-yellow-500 hover:bg-yellow-400 text-slate-900 rounded transition font-bold border border-yellow-300'
            : 'px-2 py-0.5 bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition font-bold border border-slate-500';
    }

    container.style.cursor = active ? PENCIL_CURSOR : '';
    if (active) {
        map.doubleClickZoom.disable();
        loadForecastFromCloud();
    } else {
        clearTempDrawing();
        map.dragging.enable();
        map.doubleClickZoom.enable();
    }
}

export function initForecastDrawing() {
    map.on('click', onMapClick);
    map.on('dblclick', onMapDblClick);

    const container = map.getContainer();
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);

    document.getElementById('btn-forecast-mode')?.addEventListener('click', () => {
        setForecastMode(!isForecastMode);
    });
    document.getElementById('fcst-close-panel')?.addEventListener('click', () => {
        setForecastMode(false);
    });

    document.getElementById('fcst-mode-points')?.addEventListener('click', () => {
        drawMode = 'points';
        clearTempDrawing();
        document.getElementById('fcst-mode-points')?.classList.add('bg-yellow-500', 'text-slate-900');
        document.getElementById('fcst-mode-freehand')?.classList.remove('bg-yellow-500', 'text-slate-900');
    });
    document.getElementById('fcst-mode-freehand')?.addEventListener('click', () => {
        drawMode = 'freehand';
        clearTempDrawing();
        document.getElementById('fcst-mode-freehand')?.classList.add('bg-yellow-500', 'text-slate-900');
        document.getElementById('fcst-mode-points')?.classList.remove('bg-yellow-500', 'text-slate-900');
    });

    document.getElementById('fcst-category')?.addEventListener('change', (e) => {
        const preset = CATEGORY_PRESETS[e.target.value];
        const colorEl = document.getElementById('fcst-color');
        if (preset && colorEl) colorEl.value = preset.color;
    });

    document.getElementById('fcst-save')?.addEventListener('click', saveForecastToCloud);
    document.getElementById('fcst-clear')?.addEventListener('click', () => {
        clearTempDrawing();
        polygons = [];
        renderAllPolygons();
    });
}