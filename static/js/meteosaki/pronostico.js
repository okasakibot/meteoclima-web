// static/js/meteosaki/pronostico.js
import { doc, setDoc, getDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { state, auth, db } from './config.js';
import { map } from './mapa.js';

let isForecastMode = false;
let drawMode = 'points'; // 'points' | 'freehand' | 'edit'
let drawLayerGroup = null;
let editLayerGroup = null;
let tempLine = null;
let tempMarkers = [];
let rawPoints = [];
let isDrawingFreehand = false;

// Estado principal y pilas de Deshacer / Rehacer
let polygons = [];
let historyPast = [];
let historyFuture = [];
const MAX_HISTORY = 30;
let editingPolyId = null;

const CATEGORY_PRESETS = {
    conv_q: { label: 'Convergencia Hum. (Bajos)', color: '#22c55e' },
    hum:    { label: 'Humedad Disponible (Medios)', color: '#38bdf8' },
    div:    { label: 'Divergencia (Altos)', color: '#a855f7' },
    pp:     { label: 'Pronóstico Precipitación', color: '#ef4444' },
    otro:   { label: 'Patrón / Anomalía', color: '#facc15' },
};

const PENCIL_CURSOR = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'><path fill='%23facc15' stroke='%230f172a' stroke-width='1.5' d='M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'/></svg>") 2 22, crosshair`;

// ==========================================
// 1. HISTORIAL (DESHACER / REHACER)
// ==========================================
function clonePolygons(arr) {
    return JSON.parse(JSON.stringify(arr));
}

function pushHistory() {
    historyPast.push(clonePolygons(polygons));
    if (historyPast.length > MAX_HISTORY) historyPast.shift();
    historyFuture = [];
    updateHistoryButtons();
}

function undo() {
    if (!historyPast.length) return;
    historyFuture.push(clonePolygons(polygons));
    polygons = historyPast.pop();
    if (editingPolyId && !polygons.some((p) => p.id === editingPolyId)) editingPolyId = null;
    renderAllPolygons();
    updateHistoryButtons();
}

function redo() {
    if (!historyFuture.length) return;
    historyPast.push(clonePolygons(polygons));
    polygons = historyFuture.pop();
    if (editingPolyId && !polygons.some((p) => p.id === editingPolyId)) editingPolyId = null;
    renderAllPolygons();
    updateHistoryButtons();
}

function updateHistoryButtons() {
    const btnUndo = document.getElementById('fcst-undo');
    const btnRedo = document.getElementById('fcst-redo');
    if (btnUndo) btnUndo.disabled = historyPast.length === 0;
    if (btnRedo) btnRedo.disabled = historyFuture.length === 0;
}

// ==========================================
// 2. SIMPLIFICACIÓN Y SUAVIZADO CATMULL-ROM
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
// 3. RENDERIZADO DE POLÍGONOS Y NODOS EDITABLES
// ==========================================
function ensureLayerGroups() {
    if (!drawLayerGroup) drawLayerGroup = L.layerGroup().addTo(map);
    if (!editLayerGroup) editLayerGroup = L.layerGroup().addTo(map);
}

function clearTempDrawing() {
    if (tempLine) { map.removeLayer(tempLine); tempLine = null; }
    tempMarkers.forEach((m) => map.removeLayer(m));
    tempMarkers = [];
    rawPoints = [];
    isDrawingFreehand = false;
}

function renderEditHandles() {
    ensureLayerGroups();
    editLayerGroup.clearLayers();
    if (!isForecastMode || drawMode !== 'edit' || !editingPolyId) return;

    const poly = polygons.find((p) => p.id === editingPolyId);
    if (!poly || !poly.controlPoints) return;

    poly.controlPoints.forEach((pt, idx) => {
        const icon = L.divIcon({
            className: 'fcst-handle',
            html: `<div style="width:12px;height:12px;border-radius:50%;background:#facc15;border:2px solid #0f172a;cursor:grab;"></div>`,
            iconSize: [12, 12],
            iconAnchor: [6, 6],
        });
        const handle = L.marker(pt, { icon, draggable: true, pane: 'forecastPane' });

        handle.on('dragstart', () => pushHistory());
        handle.on('drag', (e) => {
            const ll = e.target.getLatLng();
            poly.controlPoints[idx] = [Number(ll.lat.toFixed(4)), Number(ll.lng.toFixed(4))];
            poly.latlngs = smoothClosedCatmullRom(poly.controlPoints, 8);
            renderPolygonsOnly();
        });
        handle.on('dragend', () => renderAllPolygons());

        handle.addTo(editLayerGroup);
    });
}

function renderPolygonsOnly() {
    ensureLayerGroups();
    drawLayerGroup.clearLayers();

    for (const p of polygons) {
        if (!p.visible) continue;
        const isEditing = drawMode === 'edit' && p.id === editingPolyId;
        const layer = L.polygon(p.latlngs, {
            pane: 'forecastPane',
            //color: isEditing ? '#facc15' : p.color,
            color: p.color,
            weight: isEditing ? 3.5 : (p.category === 'pp' ? 2.6 : 1.8),
            fillColor: p.color,
            fillOpacity: p.opacity ?? 0.25,
            dashArray: p.category === 'pp' || isEditing ? null : '5,4',
        });

        layer.on('click', () => {
          if (isForecastMode && drawMode === 'edit') {
              editingPolyId = p.id;
              syncInputsFromSelected();
              renderAllPolygons();
          }
        });

        layer.bindTooltip(
            `<b>${p.label}</b><br><span style="font-size:10px;">${p.model.toUpperCase()} | ${p.variable} | ${p.level} | ${p.timeTag}</span>`,
            { sticky: true }
        );
        layer.addTo(drawLayerGroup);
    }
}

function renderAllPolygons() {
    renderPolygonsOnly();
    renderEditHandles();
    renderPolygonListUI();
}

function finalizePolygon(pointsLatLng) {
    if (pointsLatLng.length < 3) {
        clearTempDrawing();
        return;
    }

    pushHistory();
    const catSel = document.getElementById('fcst-category')?.value || 'conv_q';
    const preset = CATEGORY_PRESETS[catSel] || CATEGORY_PRESETS.otro;
    const customLabel = document.getElementById('fcst-label')?.value.trim();
    const color = document.getElementById('fcst-color')?.value || preset.color;

    const controlPoints = pointsLatLng.map(([lat, lng]) => [Number(lat.toFixed(4)), Number(lng.toFixed(4))]);
    const smoothed = smoothClosedCatmullRom(controlPoints, 8);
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
        controlPoints,
        latlngs: smoothed,
    });

    clearTempDrawing();
    renderAllPolygons();
}

// ==========================================
// 4. EVENTOS DE DIBUJO (PUNTOS Y MANO ALZADA)
// ==========================================
function onMapClick(e) {
    if (!isForecastMode || drawMode !== 'points') return;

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
    rawPoints.push(map.mouseEventToLatLng(e));
    const color = document.getElementById('fcst-color')?.value || '#22c55e';
    tempLine = L.polyline(rawPoints, { color, weight: 2.2 }).addTo(map);
}

function onPointerMove(e) {
    if (!isForecastMode || drawMode !== 'freehand' || !isDrawingFreehand) return;
    rawPoints.push(map.mouseEventToLatLng(e));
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
// 5. GUARDADO Y CARGA EN FIRESTORE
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
        if (statusEl) statusEl.innerText = '❌ Permisos insuficientes en Firestore.';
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
            // Compatibilidad con polígonos guardados sin controlPoints
            polygons.forEach((p) => {
                if (!p.controlPoints && p.latlngs?.length) {
                    p.controlPoints = p.latlngs.filter((_, i) => i % 8 === 0);
                }
            });
            historyPast = [];
            historyFuture = [];
            renderAllPolygons();
            updateHistoryButtons();
            if (statusEl) statusEl.innerText = `📂 Cargados ${polygons.length} polígonos`;
        }
    } catch (err) {
        console.warn('No se pudieron cargar polígonos guardados:', err);
        if (statusEl) statusEl.innerText = '⚠️ Sin permisos en Firestore (ver reglas).';
    }
}

// ==========================================
// 6. UI, MODOS Y ATAJOS DE TECLADO
// ==========================================
function setActiveToolButton(mode) {
    drawMode = mode;
    clearTempDrawing();
    const ids = {
        points: 'fcst-mode-points',
        freehand: 'fcst-mode-freehand',
        edit: 'fcst-mode-edit',
    };
    Object.entries(ids).forEach(([k, id]) => {
        const el = document.getElementById(id);
        if (!el) return;
        if (k === mode) {
            el.classList.add('bg-yellow-500', 'text-slate-900');
            el.classList.remove('bg-slate-800', 'text-slate-200');
        } else {
            el.classList.remove('bg-yellow-500', 'text-slate-900');
            el.classList.add('bg-slate-800', 'text-slate-200');
        }
    });
    map.getContainer().classList.toggle('fcst-pencil-cursor', mode !== 'edit');
    renderAllPolygons();
}

function syncInputsFromSelected() {
    if (drawMode !== 'edit' || !editingPolyId) return;
    const poly = polygons.find((p) => p.id === editingPolyId);
    if (!poly) return;

    const catEl = document.getElementById('fcst-category');
    const lblEl = document.getElementById('fcst-label');
    const colEl = document.getElementById('fcst-color');

    if (catEl) catEl.value = poly.category || 'otro';
    if (lblEl) lblEl.value = poly.label || '';
    if (colEl) colEl.value = poly.color || '#22c55e';
}

function renderPolygonListUI() {
    const list = document.getElementById('fcst-poly-list');
    if (!list) return;
    if (!polygons.length) {
        list.innerHTML = `<div class="text-[10px] text-slate-400 text-center py-2">Sin polígonos aún.</div>`;
        return;
    }

    list.innerHTML = '';
    polygons.forEach((p, idx) => {
        const isEditing = drawMode === 'edit' && p.id === editingPolyId;
        const row = document.createElement('div');
        row.className = `flex items-center justify-between gap-1 px-2 py-1 rounded border text-[10px] ${
            isEditing ? 'bg-slate-700 border-yellow-400' : 'bg-slate-800/90 border-slate-700'
        }`;
        row.innerHTML = `
            <label class="flex items-center gap-1.5 min-w-0 flex-1 cursor-pointer">
                <input type="checkbox" class="fcst-vis accent-emerald-500" ${p.visible ? 'checked' : ''}>
                <span style="width:10px; height:10px; border-radius:2px; background:${p.color}; display:inline-block; flex-shrink:0;"></span>
                <span class="truncate text-slate-100" title="${p.label} (${p.level} ${p.timeTag})">${p.label}</span>
            </label>
            <button type="button" class="fcst-edit text-yellow-300 hover:text-yellow-200 px-0.5" title="Editar vértices">✎</button>
            <button type="button" class="fcst-del text-red-400 hover:text-red-300 font-bold px-0.5" title="Eliminar">&times;</button>
        `;
        row.querySelector('.fcst-vis')?.addEventListener('change', (e) => {
            polygons[idx].visible = e.target.checked;
            renderAllPolygons();
        });
        row.querySelector('.fcst-edit')?.addEventListener('click', () => {
          editingPolyId = p.id;
          setActiveToolButton('edit');
          syncInputsFromSelected();
        });
        row.querySelector('.fcst-del')?.addEventListener('click', () => {
            pushHistory();
            if (editingPolyId === p.id) editingPolyId = null;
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

    panel?.classList.toggle('hidden', !active);
    if (btn) {
        btn.innerText = active ? '✏️ Pronosticando' : '✏️ Pronosticar';
        btn.className = active
            ? 'px-2 py-0.5 bg-yellow-500 hover:bg-yellow-400 text-slate-900 rounded transition font-bold border border-yellow-300'
            : 'px-2 py-0.5 bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition font-bold border border-slate-500';
    }

    if (active) {
        map.doubleClickZoom.disable();
        setActiveToolButton(drawMode);
        loadForecastFromCloud();
    } else {
        clearTempDrawing();
        editingPolyId = null;
        if (editLayerGroup) editLayerGroup.clearLayers();
        map.dragging.enable();
        map.doubleClickZoom.enable();
        map.getContainer().classList.remove('fcst-pencil-cursor');
    }
}

export function initForecastDrawing() {
    map.on('click', onMapClick);
    map.on('dblclick', onMapDblClick);

    const container = map.getContainer();
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);

    // Atajos de teclado: Ctrl+Z (Deshacer), Ctrl+Y (Rehacer), Escape (Cancelar trazo)
    window.addEventListener('keydown', (e) => {
        if (!isForecastMode) return;
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault();
            if (e.shiftKey) redo();
            else undo();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
            e.preventDefault();
            redo();
        } else if (e.key === 'Escape') {
            clearTempDrawing();
        }
    });

    document.getElementById('btn-forecast-mode')?.addEventListener('click', () => setForecastMode(!isForecastMode));
    document.getElementById('fcst-close-panel')?.addEventListener('click', () => setForecastMode(false));

    document.getElementById('fcst-mode-points')?.addEventListener('click', () => setActiveToolButton('points'));
    document.getElementById('fcst-mode-freehand')?.addEventListener('click', () => setActiveToolButton('freehand'));
    document.getElementById('fcst-mode-edit')?.addEventListener('click', () => setActiveToolButton('edit'));

    document.getElementById('fcst-undo')?.addEventListener('click', undo);
    document.getElementById('fcst-redo')?.addEventListener('click', redo);

    // Helper para obtener el polígono en edición
    const getEditingPoly = () =>
        drawMode === 'edit' && editingPolyId
            ? polygons.find((p) => p.id === editingPolyId)
            : null;

    document.getElementById('fcst-category')?.addEventListener('change', (e) => {
        const preset = CATEGORY_PRESETS[e.target.value];
        const colorEl = document.getElementById('fcst-color');
        if (preset && colorEl) colorEl.value = preset.color;

        const poly = getEditingPoly();
        if (poly) {
            pushHistory();
            poly.category = e.target.value;
            if (preset) poly.color = preset.color;
            poly.opacity = e.target.value === 'pp' ? 0.35 : 0.22;
            renderAllPolygons();
        }
    });

    document.getElementById('fcst-label')?.addEventListener('input', (e) => {
        const poly = getEditingPoly();
        if (poly) {
            poly.label = e.target.value;
            renderPolygonsOnly();
            renderPolygonListUI();
        }
    });

    document.getElementById('fcst-color')?.addEventListener('input', (e) => {
        const poly = getEditingPoly();
        if (poly) {
            poly.color = e.target.value;
            renderPolygonsOnly();
            renderPolygonListUI();
        }
    });

    document.getElementById('fcst-save')?.addEventListener('click', saveForecastToCloud);
    document.getElementById('fcst-clear')?.addEventListener('click', () => {
        if (!polygons.length) return;
        pushHistory();
        clearTempDrawing();
        editingPolyId = null;
        polygons = [];
        renderAllPolygons();
    });

    updateHistoryButtons();
}
