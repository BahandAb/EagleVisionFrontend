const SIGNALING_SERVER_URL = "https://api.eaglevision.dev";

// --- EAGLE AI CONFIGURATION ---
// Access codes are never stored client-side. unlockEagleAI() sends whatever the
// user typed to /api/ai/verify-password and the backend is the sole source of truth.
const EAGLE_API_BASE_URL = "https://api.eaglevision.dev";
const EAGLE_SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// --- STATE ---
let socket;
let livekitRoom = null; // NEW: LiveKit Room Instance
let currentRoomID = "", currentUserName = "Anonymous";
let isFrozen = false;
let currentTool = 'move';
// Draw colors live in tokens.css (--draw-*); swatches pass the token name.
const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
let drawColor = cssVar('--draw-red');
let drawThickness = 6;
let annotationsHidden = false;

// ADMIN STATE
let isAdmin = false;
let currentAdminKey = "";
let latestRoster = {};
let isFollowMode = false;
let isBroadcastMode = false;
let latestSnapshotUrl = null;

// VIEW STATE
let isPhotoMode = false;

// ERASER STATE
let eraserMode = 'stroke';

// TRANSFORM STATE
let scale = 1.0;
let panX = 0, panY = 0;
let isPanning = false;
let startPanX = 0, startPanY = 0;
let lastSyncTime = 0;

// HISTORY STATE
// Annotations are stored in "world" units: the picture's square (the centered square the
// photo or video frame fills, see contentBox) is always WORLD x WORLD, whatever its size on screen. That keeps drawings in the same spot when the window or
// phone is resized or rotated, and lets the host's broadcast drawings land in the same
// place on every student's screen, whatever their screen size.
const WORLD = 1000;
let history = [];
let currentStroke = null;
// World units per unzoomed CSS pixel (for sizes that should look the same on any screen).
// The viewport box is not always square (phone layouts squeeze its height), so the picture
// sits in a centered square of side s, offset by (ox, oy) inside the box (unzoomed CSS px).
function contentBox() { const w = viewport.offsetWidth, h = viewport.offsetHeight, s = Math.max(1, Math.min(w, h)); return { s: s, ox: (w - s) / 2, oy: (h - s) / 2 }; }
function worldPerCssPx() { return WORLD / contentBox().s; }

let canvas, ctx, videoEl, photoEl, zoomLayer, viewport, statusTag;

window.onload = function () {
    if (typeof initImageProcessor === 'function') initImageProcessor();

    const code = sessionStorage.getItem("eagleSessionCode");
    const name = sessionStorage.getItem("eagleUserName");

    // Redirect if direct access without code
    if (!code) { window.location.href = "/"; return; }

    currentRoomID = code;
    currentUserName = name || "Anonymous";

    document.getElementById("displaySessionCode").innerText = currentRoomID;

    videoEl = document.getElementById("remoteVideo");
    photoEl = document.getElementById("staticPhoto");
    canvas = document.getElementById("annotationCanvas");
    zoomLayer = document.getElementById("zoomLayer");
    viewport = document.getElementById("viewportContainer");
    statusTag = document.getElementById("statusTag");
    ctx = canvas.getContext('2d');

    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);
    // The side panel animates its width, so the viewport changes size after the window
    // resize event. Watch the viewport itself so the canvas always matches it.
    if (window.ResizeObserver) new ResizeObserver(resizeCanvas).observe(viewport);

    initSidebarResize();
    initRailKeyboard();

    canvas.addEventListener('mousedown', handleStart);
    canvas.addEventListener('mousemove', handleMove);
    canvas.addEventListener('mouseup', handleEnd);
    canvas.addEventListener('mouseout', handleEnd);
    canvas.addEventListener('touchstart', handleStart, { passive: false });
    canvas.addEventListener('touchmove', handleMove, { passive: false });
    canvas.addEventListener('touchend', handleEnd);
    viewport.addEventListener('wheel', handleWheel, { passive: false });

    // Host Controls and Developer Mode are for the instructor: hidden from students. The Host
    // Controls tab shows for someone who joined as the instructor (so they can retry the key),
    // and both show once the key is accepted.
    if (sessionStorage.getItem("eagleAdminKey")) showHostTabs(false);
    const demoImage = getDemoImage(currentRoomID);
    if (demoImage) startDemoSession(demoImage); else startConnection();
    updateTransform();
    updateEraserIcon();
};

// Rail tabs are divs with role="button"; let Enter and Space open them like a click.
function initRailKeyboard() {
    document.querySelectorAll('.activity-icon[role="button"]').forEach(el => {
        el.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
        });
    });
}

// --- SIDEBAR RESIZE (DESKTOP ONLY) ---
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 520;

function clampSidebarWidth(width) {
    return Math.min(Math.max(width, SIDEBAR_MIN_WIDTH), SIDEBAR_MAX_WIDTH);
}

function applySidebarWidth(width) {
    const clamped = clampSidebarWidth(width);
    document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
    localStorage.setItem('eagleSidebarWidth', String(clamped));
    resizeCanvas();
}

function initSidebarResize() {
    const sidePanel = document.getElementById('sidePanel');
    const resizer = document.getElementById('sidebarResizer');
    const layout = document.querySelector('.main-layout');
    const activityBar = document.querySelector('.activity-bar');

    if (!sidePanel || !resizer || !layout) return;

    const storedWidth = parseInt(localStorage.getItem('eagleSidebarWidth') || '', 10);
    if (!Number.isNaN(storedWidth) && window.innerWidth > 900) {
        applySidebarWidth(storedWidth);
    }

    let isDragging = false;

    const onMouseMove = (e) => {
        if (!isDragging) return;
        const layoutRect = layout.getBoundingClientRect();
        const activityWidth = activityBar ? activityBar.getBoundingClientRect().width : 0;
        const newWidth = e.clientX - layoutRect.left - activityWidth;
        applySidebarWidth(newWidth);
    };

    const stopDrag = () => {
        if (!isDragging) return;
        isDragging = false;
        document.body.classList.remove('resizing-sidebar');
        resizer.classList.remove('dragging');
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', stopDrag);
    };

    resizer.addEventListener('mousedown', (e) => {
        if (window.innerWidth <= 900) return;
        if (sidePanel.classList.contains('collapsed')) return;
        e.preventDefault();
        isDragging = true;
        document.body.classList.add('resizing-sidebar');
        resizer.classList.add('dragging');
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', stopDrag);
    });

    window.addEventListener('resize', () => {
        if (window.innerWidth <= 900) return;
        const width = parseInt(localStorage.getItem('eagleSidebarWidth') || '', 10);
        if (!Number.isNaN(width)) applySidebarWidth(width);
    });
}

function leaveSession() {
    if (livekitRoom) livekitRoom.disconnect();
    sessionStorage.clear();
    window.location.href = "/";
}

// --- SNAPSHOT LOGIC ---
function takeSnapshot() {
    const snapCanvas = getAdjustedCanvas({ cropToSquare: true });
    if (!snapCanvas) return evToast("There's no picture to save yet. Wait for the video to show up.", { kind: 'warn', key: 'snap' });
    const size = snapCanvas.width;
    const sCtx = snapCanvas.getContext('2d');

    // 2. Save CLEAN version for Broadcasting
    latestSnapshotUrl = snapCanvas.toDataURL('image/jpeg', 0.6);

    // 3. Draw Annotations on top (for Local Gallery only)
    if (!annotationsHidden) {
        sCtx.save();
        const b = contentBox(), d = canvas.width / Math.max(1, viewport.offsetWidth);
        sCtx.drawImage(canvas, d * b.ox, d * b.oy, d * b.s, d * b.s, 0, 0, size, size);
        sCtx.restore();
    }

    // 4. Save ANNOTATED version to Gallery
    const galleryUrl = snapCanvas.toDataURL('image/jpeg', 0.6);
    addToGallery(galleryUrl);

    const f = document.createElement('div'); f.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;background:white;opacity:1;transition:opacity 0.2s';
    viewport.appendChild(f); setTimeout(() => { f.style.opacity = '0'; setTimeout(() => f.remove(), 200); }, 50);
}

function broadcastLastSnapshot() {
    if (!latestSnapshotUrl) return evToast('Take a snapshot first, then send it.', { kind: 'warn', key: 'snap' });
    evConfirm({ title: 'Send this snapshot?', text: 'Every student switches to Photo Mode and sees your last snapshot.', ok: 'Send' }).then(yes => {
        if (!yes) return;
        socket.emit('admin_broadcast_image', { room: currentRoomID, image: latestSnapshotUrl });
        evToast('Snapshot sent to students.', { key: 'cmd' });
    });
}

// --- ADMIN FEATURES ---
function attemptAdminLogin() {
    const key = document.getElementById("adminKeyInput").value.trim();
    if (!key) { document.getElementById("adminKeyInput").focus(); return evToast('Type the instructor key first.', { kind: 'warn', key: 'admin' }); }
    currentAdminKey = key;
    socket.emit('admin_login', { room: currentRoomID, key: key });
}
function kickUser(sid) {
    const who = (latestRoster && latestRoster[sid] && latestRoster[sid].name) || 'this student';
    evConfirm({ title: `Remove ${who}?`, text: 'They leave the session and can join again with the code.', ok: 'Remove', danger: true }).then(yes => {
        if (yes) socket.emit('kick_student', { room: currentRoomID, key: currentAdminKey, target_sid: sid });
    });
}
function triggerRequestPhoto() { if (!isAdmin) return; socket.emit('admin_trigger_photo', { room: currentRoomID, key: currentAdminKey }); evToast('Asking the host camera for a photo...', { key: 'cmd' }); }
function triggerReturnLive() { if (!isAdmin) return; socket.emit('admin_return_live', { room: currentRoomID, key: currentAdminKey }); }
function toggleFollowMode() { isFollowMode = document.getElementById("checkFollowMode").checked; if (isFollowMode) broadcastViewSync(); }
function toggleBroadcastMode() { isBroadcastMode = document.getElementById("checkBroadcast").checked; undoUpdateUI(); }
function adminClearAll() {
    evConfirm({ title: "Erase every student's drawings?", text: 'This clears the drawings on all screens and cannot be undone.', ok: 'Erase', danger: true }).then(yes => {
        if (!yes) return;
        socket.emit('admin_clear_all', { room: currentRoomID, key: currentAdminKey }); clearAnnotations();
        evToast('Cleared every screen.', { key: 'cmd' });
    });
}
function broadcastViewSync() {
    if (!isAdmin || !isFollowMode) return;
    const now = Date.now(); if (now - lastSyncTime < 100) return; lastSyncTime = now;
    socket.emit('admin_sync_view', { room: currentRoomID, panX: panX / viewport.offsetWidth, panY: panY / viewport.offsetHeight, scale: scale });
}

function showHostTabs(includeDev) {
    const h = document.getElementById('tabHost'); if (h) h.hidden = false;
    const d = document.getElementById('tabDev'); if (d && includeDev) d.hidden = false;
}

// --- VIEWPORT MESSAGE (no server, waiting for video, video stopped) ---
let hasLiveVideo = false;
function showViewportMessage(icon, text) {
    const box = document.getElementById('viewportMessage'); if (!box) return;
    box.querySelector('.material-icons').textContent = icon;
    box.querySelector('.viewport-message-text').textContent = text;
    box.hidden = false;
}
function hideViewportMessage() { const box = document.getElementById('viewportMessage'); if (box) box.hidden = true; }
function showWaitingForVideo() { if (!isPhotoMode && !hasLiveVideo) showViewportMessage('hourglass_empty', "Connected. Waiting for the instructor's video..."); }

// --- VIEW MODES ---
function enterPhotoMode(imageUrl) {
    isPhotoMode = true;
    videoEl.style.display = 'none';
    photoEl.style.display = 'block';
    photoEl.src = imageUrl;
    hideViewportMessage();
    statusTag.innerText = "● PHOTO MODE"; statusTag.style.display = "block"; statusTag.style.background = "var(--success)";
    if (isAdmin) { document.getElementById('btnModeLive').classList.remove('active'); document.getElementById('btnModePhoto').classList.add('active'); }
    scale = 1.0; panX = 0; panY = 0; updateTransform(); resizeCanvas();
}
function enterLiveMode() {
    isPhotoMode = false;
    photoEl.style.display = 'none';
    videoEl.style.display = 'block';
    statusTag.innerText = "● LIVE (HC)"; statusTag.style.display = "block"; statusTag.style.background = "var(--danger)";
    if (isAdmin) { document.getElementById('btnModePhoto').classList.remove('active'); document.getElementById('btnModeLive').classList.add('active'); }
    showWaitingForVideo();
}

function renderRoster() {
    const list = document.getElementById("studentRosterList"); const count = document.getElementById("studentCount");
    list.innerHTML = ""; let c = 0;
    for (const [sid, user] of Object.entries(latestRoster)) {
        c++; const isMe = (sid === socket.id);
        // Names are typed by other users, so they go in as text, never as HTML.
        const wrap = document.createElement("div");
        const nameEl = document.createElement("span"); nameEl.style.color = isMe ? 'var(--accent)' : 'var(--gray-dd)'; nameEl.textContent = user.name; wrap.appendChild(nameEl);
        if (user.role === 'admin') { const v = document.createElement("span"); v.className = "material-icons"; v.style.cssText = "font-size:14px;color:var(--accent)"; v.textContent = "verified"; wrap.append(" ", v); }
        const item = document.createElement("div"); item.className = "roster-item"; item.appendChild(wrap);
        if (isAdmin && !isMe) { const b = document.createElement("button"); b.className = "btn-kick"; b.textContent = "KICK"; b.addEventListener('click', () => kickUser(sid)); item.appendChild(b); }
        list.appendChild(item);
    }
    count.innerText = `(${c})`;
}

// --- UI HELPERS ---
function togglePanel(panelId) {
    const panels = document.querySelectorAll('.panel-content'); const sidePanel = document.getElementById('sidePanel');
    let isOpening = true;
    panels.forEach(p => { if (p.id === 'panel-' + panelId) { if (p.classList.contains('active')) isOpening = false; p.classList.toggle('active'); } else { p.classList.remove('active'); } });
    document.querySelectorAll('.activity-icon').forEach(i => i.classList.remove('active'));
    if (isOpening) { sidePanel.classList.remove('collapsed'); document.querySelector(`.activity-icon[onclick="togglePanel('${panelId}')"]`).classList.add('active'); } else { sidePanel.classList.add('collapsed'); }
}
function setTool(tool) {
    if (tool === 'eraser' && currentTool === 'eraser') { eraserMode = (eraserMode === 'normal') ? 'stroke' : 'normal'; updateEraserIcon(); return; }
    currentTool = tool; if (tool !== 'text') textToolDeselect(); document.querySelectorAll('.tool-btn').forEach(b => b.classList.remove('active'));
    const btn = document.getElementById('btnTool' + tool.charAt(0).toUpperCase() + tool.slice(1)); if (btn) btn.classList.add('active');
    if (tool === 'eraser') { updateEraserIcon(); canvas.style.cursor = 'crosshair'; }
    else { canvas.style.cursor = (tool === 'move') ? 'grab' : (tool === 'text') ? 'text' : 'crosshair'; }
}
function updateEraserIcon() { const icon = document.querySelector('#btnToolEraser span'); if (icon) icon.innerText = (eraserMode === 'normal') ? 'cleaning_services' : 'delete_sweep'; }
function setColor(token, el) { drawColor = cssVar(token); document.querySelectorAll('.color-swatch').forEach(e => e.classList.remove('active')); el.classList.add('active'); }
function setThickness(t, el) { drawThickness = t; document.querySelectorAll('.thickness-btn').forEach(e => e.classList.remove('active')); el.classList.add('active'); }

// --- MATH ---
function getLocalPos(e) { const rect = canvas.getBoundingClientRect(); const cx = e.touches ? e.touches[0].clientX : e.clientX; const cy = e.touches ? e.touches[0].clientY : e.clientY;
    // rect includes the zoom; convert to unzoomed box px, then to the picture's square
    const z = rect.width / Math.max(1, viewport.offsetWidth); const b = contentBox();
    return { x: ((cx - rect.left) / z - b.ox) / b.s * WORLD, y: ((cy - rect.top) / z - b.oy) / b.s * WORLD }; }
function clampPan() {
    const cW = viewport.offsetWidth; const cH = viewport.offsetHeight;
    const contentW = cW * scale; const contentH = cH * scale;
    const minX = cW - contentW; const minY = cH - contentH;
    if (minX > 0) panX = 0; else panX = Math.max(minX, Math.min(0, panX));
    if (minY > 0) panY = 0; else panY = Math.max(minY, Math.min(0, panY));
}
function updateTransform() { if (zoomLayer) zoomLayer.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`; }

// --- INPUT ---
function handleStart(e) {
    if (annotationsHidden) return;
    undoBegin();
    if (e.touches) { if (e.touches.length > 1) return; e.preventDefault(); }
    const pos = getLocalPos(e);
    if (currentTool === 'move') { isPanning = true; canvas.style.cursor = 'grabbing'; startPanX = (e.touches ? e.touches[0].clientX : e.clientX) - panX; startPanY = (e.touches ? e.touches[0].clientY : e.clientY) - panY; }
    else if (currentTool === 'draw') { currentStroke = { type: 'stroke', color: drawColor, width: drawThickness * worldPerCssPx(), points: [{ x: pos.x, y: pos.y }] }; history.push(currentStroke); undoAdd(currentStroke); redrawCanvas(); }
    else if (currentTool === 'eraser') { if (eraserMode === 'normal') { currentStroke = { type: 'stroke', color: 'eraser', width: drawThickness * 5 * worldPerCssPx(), points: [{ x: pos.x, y: pos.y }] }; history.push(currentStroke); undoAdd(currentStroke); redrawCanvas(); } else checkStrokeHit(pos); }
    else if (currentTool === 'count') {
        let hitIndex = -1; for (let i = history.length - 1; i >= 0; i--) { if (history[i].type === 'dot') { const dx = history[i].x - pos.x; const dy = history[i].y - pos.y; if (Math.sqrt(dx * dx + dy * dy) < 15 * worldPerCssPx() / scale) { hitIndex = i; break; } } }
        if (hitIndex !== -1) { const gone = history.splice(hitIndex, 1)[0]; undoRemove(gone, hitIndex); } else { const dot = { type: 'dot', x: pos.x, y: pos.y, color: drawColor }; history.push(dot); undoAdd(dot); if (isAdmin && isBroadcastMode) socket.emit('admin_broadcast_stroke', { room: currentRoomID, stroke: dot }); }
        redrawCanvas();
    } else if (currentTool === 'text') {
        textToolStart(pos, e);
    }
}
function handleMove(e) {
    if (e.touches) e.preventDefault();
    if (currentTool === 'text') { textToolMove(e); return; }
    if (currentTool === 'move' && isPanning) { const cx = e.touches ? e.touches[0].clientX : e.clientX; const cy = e.touches ? e.touches[0].clientY : e.clientY; panX = cx - startPanX; panY = cy - startPanY; clampPan(); updateTransform(); broadcastViewSync(); }
    else if (currentTool === 'draw' && currentStroke) { const pos = getLocalPos(e); currentStroke.points.push({ x: pos.x, y: pos.y }); redrawCanvas(); }
    else if (currentTool === 'eraser') { const pos = getLocalPos(e); if (eraserMode === 'normal' && currentStroke) { currentStroke.points.push({ x: pos.x, y: pos.y }); redrawCanvas(); } else if (eraserMode === 'stroke') checkStrokeHit(pos); }
}
function handleEnd() { textToolEnd(); undoEnd(); isPanning = false; if (currentTool === 'move') canvas.style.cursor = 'grab'; if (currentStroke && isAdmin && isBroadcastMode) socket.emit('admin_broadcast_stroke', { room: currentRoomID, stroke: currentStroke }); currentStroke = null; }
function checkStrokeHit(pos) { const hitRadius = 10 * worldPerCssPx() / scale; let didRemove = false; for (let i = history.length - 1; i >= 0; i--) { const item = history[i]; if (item.type === 'stroke' && item.color !== 'eraser') { for (let pt of item.points) { const dx = pt.x - pos.x; const dy = pt.y - pos.y; if (Math.sqrt(dx * dx + dy * dy) < hitRadius) { undoRemove(history.splice(i, 1)[0], i); didRemove = true; break; } } } } if (didRemove) redrawCanvas(); }
function handleWheel(e) { e.preventDefault(); const rect = viewport.getBoundingClientRect(); const mouseX = e.clientX - rect.left; const mouseY = e.clientY - rect.top; const worldX = (mouseX - panX) / scale; const worldY = (mouseY - panY) / scale; const dir = e.deltaY > 0 ? -1 : 1; scale = Math.min(Math.max(1.0, scale + (dir * 0.1 * scale)), 5.0); panX = mouseX - worldX * scale; panY = mouseY - worldY * scale; clampPan(); updateTransform(); broadcastViewSync(); }

function redrawCanvas() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height); let dotCount = 0;
    const b = contentBox(), d = canvas.width / Math.max(1, viewport.offsetWidth), k = d * b.s / WORLD; ctx.setTransform(k, 0, 0, k, d * b.ox, d * b.oy);
    const px = worldPerCssPx();
    history.forEach(item => {
        if (item.type === 'stroke') { ctx.beginPath(); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = item.width; ctx.globalCompositeOperation = (item.color === 'eraser') ? 'destination-out' : 'source-over'; if (item.color !== 'eraser') ctx.strokeStyle = item.color; if (item.points.length > 0) { ctx.moveTo(item.points[0].x, item.points[0].y); for (let i = 1; i < item.points.length; i++) ctx.lineTo(item.points[i].x, item.points[i].y); } ctx.stroke(); ctx.globalCompositeOperation = 'source-over'; }
        else if (item.type === 'dot') { dotCount++; ctx.beginPath(); ctx.arc(item.x, item.y, 10 * px, 0, 2 * Math.PI); ctx.fillStyle = item.color; ctx.fill(); ctx.lineWidth = 2 * px; ctx.strokeStyle = "white"; ctx.stroke(); ctx.fillStyle = "black"; ctx.font = "bold " + (10 * px) + "px Arial"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(dotCount, item.x, item.y); }
        else if (item.type === 'text') { drawTextItem(item); }
    });
    drawTextSelection();
    const badge = document.getElementById('countBadge'); if (badge) { badge.innerText = dotCount; badge.style.display = dotCount > 0 ? 'flex' : 'none'; }
}
function resizeCanvas() {
    // Sharp lines on high-density screens: back the canvas with device pixels.
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.round(viewport.offsetWidth * dpr), h = Math.round(viewport.offsetHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    redrawCanvas();
    if (typeof textToolReposition === 'function') textToolReposition();
}
function clearAnnotations() { history = []; undoReset(); redrawCanvas(); }
function toggleAnnotationVisibility() { annotationsHidden = !annotationsHidden; canvas.style.opacity = annotationsHidden ? '0' : '1'; canvas.style.pointerEvents = annotationsHidden ? 'none' : 'auto'; }
// Only show pictures sent as data: URLs; anything else (javascript:, remote links) is dropped.
function isSafeImageUrl(url) { return typeof url === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url); }
function addToGallery(url) { if (!isSafeImageUrl(url)) return; const d = document.createElement('div'); d.style.cssText = `height: 100px; background-image: url('${url}'); background-size: cover; background-position: center; border-radius: 6px; border: 1px solid var(--gray-44); cursor: pointer;`; d.onclick = () => { document.getElementById('modalImage').src = url; document.getElementById('modalDownload').href = url; document.getElementById('photoModal').style.display = 'flex'; }; document.getElementById('galleryGrid').prepend(d); }

// --- DEMO SESSIONS (codes 000-009) ---
// Offline demo for showing EagleVision without a microscope or a live backend:
// no socket/LiveKit connection, just a real EagleVision snapshot in Photo Mode.
// All drawing, zoom, snapshot and image-adjust tools work locally.
// Code "00N" opens DEMO_IMAGES[N]; max 10 codes (000-009).
const DEMO_IMAGES = [47, 83, 48, 1, 12, 30, 31, 52, 62, 67]
    .map(n => `assets/V2%20Assets/Snapshots/snapshot%20(${n}).png`);
function getDemoImage(code) {
    const m = /^00(\d)$/.exec(code);
    return m ? (DEMO_IMAGES[Number(m[1])] || null) : null;
}
function startDemoSession(imageUrl) {
    // Inert stand-in so host-only/broadcast code paths that touch `socket` don't throw.
    socket = { id: 'demo', connected: false, emit() {}, on() {}, disconnect() {} };
    document.getElementById("displaySessionCode").innerText = currentRoomID; // "DEMO" shows once, in the status tag
    photoEl.onload = () => { resizeCanvas(); photoEl.onload = null; };
    enterPhotoMode(imageUrl);
    statusTag.innerText = "● DEMO";
}

// --- CONNECTION LOGIC ---
function startConnection() {
    // FIX: Add transports option to allow Polling (Firewall Bypass)
    socket = io(SIGNALING_SERVER_URL, {
        transports: ['polling', 'websocket']
    });
    showViewportMessage('sync', 'Connecting to the EagleVision server...');

    // Without these, a student facing a down server just saw a blank gray box.
    socket.on('connect_error', () => {
        if (!hasLiveVideo && !isPhotoMode) showViewportMessage('cloud_off', "Can't reach the EagleVision server right now. Trying again...");
    });
    socket.on('disconnect', () => {
        if (!hasLiveVideo && !isPhotoMode) showViewportMessage('cloud_off', 'Lost connection to the server. Trying to reconnect...');
    });

    // VALIDATION HANDLER
    socket.on('join_error', (data) => {
        endWithMessage("Couldn't join the session", (data && data.message) || 'The server turned down this session code.');
    });

    socket.on("connect", () => { socket.emit("join_room", { room: currentRoomID, username: currentUserName }); showWaitingForVideo(); });
    socket.on("session_ended", () => { endWithMessage('The session has ended', 'Your instructor ended the session.'); });
    socket.on("kicked", () => { endWithMessage('You were removed from the session', 'Your instructor removed you. You can join again with the session code.'); });
    socket.on("admin_access_granted", () => { isAdmin = true; showHostTabs(true); evToast('Instructor controls are on.', { key: 'admin' }); document.getElementById("adminLoginForm").style.display = 'none'; document.getElementById("adminControlsArea").style.display = 'block'; renderRoster(); setThemesLocked(themesLocked); document.getElementById('checkLockThemes').checked = themesLocked; });
    socket.on("admin_access_denied", () => { sessionStorage.removeItem("eagleAdminKey"); evToast("That instructor key wasn't accepted. Check the key, and make sure the session has been started on the host page.", { kind: 'error', key: 'admin' }); });
    socket.on("themes_locked_update", (d) => { setThemesLocked(d && d.locked); });
    let triedSavedKey = false;
    socket.on("roster_update", (r) => {
        latestRoster = r; renderRoster();
        // "I am the instructor" key from the join page: log in once we're in the room.
        // (Waiting for the roster makes sure join_room has finished on the server.)
        const savedKey = sessionStorage.getItem("eagleAdminKey");
        if (savedKey && !triedSavedKey && !isAdmin) { triedSavedKey = true; currentAdminKey = savedKey; socket.emit('admin_login', { room: currentRoomID, key: savedKey }); }
    });
    socket.on("instruction_received", (d) => { if (d && d.message) evToast(String(d.message), { kind: 'message', title: 'Message from your instructor' }); });
    socket.on("sync_view_command", (data) => { scale = data.scale; panX = data.panX * viewport.offsetWidth; panY = data.panY * viewport.offsetHeight; clampPan(); updateTransform(); });
    socket.on("receive_broadcast_stroke", (stroke) => { applyRemoteStroke(stroke); });
    socket.on("receive_clear_command", () => { clearAnnotations(); });
    socket.on("receive_broadcast_image", (imgData) => { if (!isSafeImageUrl(imgData)) return; enterPhotoMode(imgData); evToast('Your instructor switched to Photo Mode.', { key: 'mode' }); });
    socket.on("return_to_live", () => { enterLiveMode(); evToast('Your instructor switched back to the live video.', { key: 'mode' }); });

    // NEW: Listen for the Video Ticket (LiveKit)
    socket.on("livekit_token", async (data) => {
        console.log("Connecting to Video Server...", data.url);
        console.log("Token received (first 20 chars):", data.token.substring(0, 20) + "...");

        livekitRoom = new LivekitClient.Room({
            adaptiveStream: true,
            dynacast: true
        });

        // Listen for participant connected
        livekitRoom.on(LivekitClient.RoomEvent.ParticipantConnected, (participant) => {
            console.log("👤 Participant connected:", participant.identity);
        });

        // Listen for track published (not subscribed yet)
        livekitRoom.on(LivekitClient.RoomEvent.TrackPublished, (publication, participant) => {
            console.log("📤 Track published:", publication.kind, "from", participant.identity);
            console.log("Publication details:", publication);
        });

        // When a video track arrives, show it
        livekitRoom.on(LivekitClient.RoomEvent.TrackSubscribed, (track, publication, participant) => {
            console.log("📥 Track subscribed:", track.kind, "from", participant.identity);
            if (track.kind === LivekitClient.Track.Kind.Video) {
                const videoElement = document.getElementById("remoteVideo");
                track.attach(videoElement);
                hasLiveVideo = true;
                if (!isPhotoMode) hideViewportMessage();
                if (!isPhotoMode) {
                    statusTag.style.display = "block";
                    statusTag.innerText = "● LIVE (HC)";
                    statusTag.style.background = "var(--danger)";
                }
                setTimeout(resizeCanvas, 500);
            }
        });

        livekitRoom.on(LivekitClient.RoomEvent.TrackUnsubscribed, (track) => {
            if (track.kind !== LivekitClient.Track.Kind.Video) return;
            hasLiveVideo = false;
            if (!isPhotoMode) { statusTag.style.display = "none"; showViewportMessage('videocam_off', "The instructor's video stopped. It will show here again when they're back."); }
        });

        // Connect using the ticket
        try {
            await livekitRoom.connect(data.url, data.token);
            console.log("LiveKit room connected");
        } catch (error) {
            console.error("LiveKit connection failed:", error);
            if (!isPhotoMode) showViewportMessage('videocam_off', "Couldn't connect to the video server. Try leaving and joining again.");
        }
    });
}

function toggleFreeze() { isFrozen = !isFrozen; if (isFrozen) { videoEl.pause(); document.getElementById('iconFreeze').innerText = "play_arrow"; } else { videoEl.play(); document.getElementById('iconFreeze').innerText = "pause"; } const fb = document.getElementById('btnFreeze'); if (fb) fb.setAttribute('aria-label', isFrozen ? 'Resume video' : 'Pause video'); }
function closeModal() { document.getElementById('photoModal').style.display = 'none'; }

// Text annotations (add / drag / resize / rotate / edit) live in text-tool.js.

// ==========================================
// EAGLE AI SYSTEM
// ==========================================

// Eagle AI State Management
let eagleAITier = null; // null, 'basic', or 'pro'
let eaglePassword = null;
let savedAnalyses = JSON.parse(localStorage.getItem('eagleAnalyses') || '[]');
let eagleSessionTimeout;
const EAGLE_DEFAULT_PLACEHOLDER = 'Enter access code';
const EAGLE_PRO_PLACEHOLDER = 'Enter Pro access code';

function setEaglePasswordPlaceholder(text) {
    const passwordInput = document.getElementById('eaglePasswordInput');
    if (passwordInput) passwordInput.placeholder = text;
}

function lockEagleAI() {
    eagleAITier = null;
    eaglePassword = null;
    clearTimeout(eagleSessionTimeout);

    const errorDiv = document.getElementById('eagle-error');
    const passwordEntry = document.getElementById('eagle-password-entry');
    const basicTier = document.getElementById('eagle-basic-tier');
    const proTier = document.getElementById('eagle-pro-tier');
    const results = document.getElementById('eagle-results');
    const passwordInput = document.getElementById('eaglePasswordInput');

    if (passwordEntry) passwordEntry.style.display = 'block';
    if (basicTier) basicTier.style.display = 'none';
    if (proTier) proTier.style.display = 'none';
    if (results) results.style.display = 'none';
    if (passwordInput) passwordInput.value = '';
    if (errorDiv) errorDiv.style.display = 'none';
    setEaglePasswordPlaceholder(EAGLE_DEFAULT_PLACEHOLDER);
}

// Unlock Eagle AI with password — verified server-side, the frontend never holds real passwords
async function unlockEagleAI() {
    const password = document.getElementById('eaglePasswordInput').value.trim();
    const errorDiv = document.getElementById('eagle-error');
    if (!password) return;

    // Always start from locked state before validating
    lockEagleAI();

    try {
        const response = await fetch(`${EAGLE_API_BASE_URL}/api/ai/verify-password`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password })
        });
        const result = await response.json();

        if (!response.ok || !result.success) {
            errorDiv.textContent = '❌ Invalid access code';
            errorDiv.style.display = 'block';
            return;
        }

        eagleAITier = result.tier;
        eaglePassword = password;
        errorDiv.style.display = 'none';
        document.getElementById('eagle-password-entry').style.display = 'none';

        if (result.tier === 'pro') {
            document.getElementById('eagle-pro-tier').style.display = 'block';

            // Add character counter for custom questions
            const customQuestionInput = document.getElementById('customQuestionInput');
            if (customQuestionInput && !customQuestionInput.dataset.listenerBound) {
                customQuestionInput.addEventListener('input', updateCharCount);
                customQuestionInput.dataset.listenerBound = 'true';
            }
        } else {
            document.getElementById('eagle-basic-tier').style.display = 'block';
        }
        resetEagleSession();
    } catch (error) {
        errorDiv.textContent = 'Network error: ' + error.message;
        errorDiv.style.display = 'block';
    }
}

// Update character count for custom questions
function updateCharCount() {
    const textarea = document.getElementById('customQuestionInput');
    const charCount = document.getElementById('charCount');
    if (textarea && charCount) {
        charCount.textContent = textarea.value.length;
    }
}

// Upgrade from Basic to Pro
function upgradeToPro() {
    document.getElementById('eagle-basic-tier').style.display = 'none';
    document.getElementById('eagle-password-entry').style.display = 'block';
    document.getElementById('eaglePasswordInput').value = '';
    setEaglePasswordPlaceholder(EAGLE_PRO_PLACEHOLDER);
    const errorDiv = document.getElementById('eagle-error');
    if (errorDiv) errorDiv.style.display = 'none';
    const results = document.getElementById('eagle-results');
    if (results) results.style.display = 'none';
}

// Session timeout for security (30 minutes)
function resetEagleSession() {
    clearTimeout(eagleSessionTimeout);
    eagleSessionTimeout = setTimeout(() => {
        lockEagleAI();
        evToast('Eagle AI locked after 30 minutes. Enter your access code again.', { kind: 'warn', key: 'eagle' });
    }, EAGLE_SESSION_TIMEOUT_MS);
}

// Unified Analyze (Basic & Pro)
async function analyzeSpecimen() {
    if (!eaglePassword) return;

    const groupName = eagleAITier === 'pro' ? 'eagleModePro' : 'eagleModeBasic';
    const selected = document.querySelector(`input[name="${groupName}"]:checked`);
    const mode = selected ? selected.value : 'standard';

    if (mode === 'detailed' && eagleAITier !== 'pro') {
        displayEagleError('Detailed mode requires Pro access.');
        return;
    }

    const imageData = captureCurrentFrame();
    if (!imageData) {
        evToast("There's no picture yet. Wait for the video to show up.", { kind: 'warn', key: 'eagle' });
        return;
    }

    const loadingLabel = mode === 'quick' ? 'Running quick analysis...' : mode === 'detailed' ? 'Performing detailed analysis...' : 'Analyzing specimen...';
    showLoadingState(loadingLabel);
    resetEagleSession(); // Reset timeout on activity

    try {
        const response = await fetch(`${EAGLE_API_BASE_URL}/api/ai/analyze`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                password: eaglePassword,
                image: imageData.split(',')[1],
                mode: mode
            })
        });

        const result = await response.json();

        if (response.ok && result.success) {
            displayEagleResults(result.response, mode);
        } else {
            displayEagleError(result.error || 'Analysis failed');
        }
    } catch (error) {
        displayEagleError('Network error: ' + error.message);
    }
}

// Custom Question (Pro only)
async function askCustomQuestion() {
    if (eagleAITier !== 'pro') return;

    const question = document.getElementById('customQuestionInput').value.trim();
    if (!question) {
        evToast('Type a question first.', { kind: 'warn', key: 'eagle' });
        return;
    }

    const imageData = captureCurrentFrame();
    if (!imageData) {
        evToast("There's no picture yet. Wait for the video to show up.", { kind: 'warn', key: 'eagle' });
        return;
    }

    showLoadingState('Processing your question...');
    resetEagleSession(); // Reset timeout on activity

    try {
        const response = await fetch(`${EAGLE_API_BASE_URL}/api/ai/custom-question`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                password: eaglePassword,
                image: imageData.split(',')[1],
                question: question
            })
        });

        const result = await response.json();

        if (response.ok) {
            displayEagleResults(result.description, 'Custom Analysis');
            document.getElementById('customQuestionInput').value = '';
            updateCharCount();
        } else {
            displayEagleError(result.error || 'Analysis failed');
        }
    } catch (error) {
        displayEagleError('Network error: ' + error.message);
    }
}

// Display results with markdown support
function displayEagleResults(text, analysisType) {
    const resultsDiv = document.getElementById('eagle-results');
    const responseDiv = document.getElementById('eagle-response');

    // Convert markdown-style formatting to HTML (escape first so the response can't inject HTML)
    let formattedText = escapeHtml(text)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.+?)\*/g, '<em>$1</em>')
        .replace(/\n/g, '<br>');

    const label = analysisType === 'quick' ? 'Quick ID' : analysisType === 'detailed' ? 'Detailed Analysis' : analysisType === 'standard' ? 'Standard Analysis' : analysisType;
    responseDiv.innerHTML = `<div class="analysis-type">${escapeHtml(label)}</div>${formattedText}`;
    responseDiv.classList.toggle('compact', analysisType === 'quick');
    resultsDiv.style.display = 'block';

    // Save to history
    savedAnalyses.unshift({
        timestamp: new Date().toISOString(),
        type: analysisType,
        result: text
    });
    if (savedAnalyses.length > 50) savedAnalyses = savedAnalyses.slice(0, 50);
    localStorage.setItem('eagleAnalyses', JSON.stringify(savedAnalyses));
}

function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function displayEagleError(message) {
    const resultsDiv = document.getElementById('eagle-results');
    const responseDiv = document.getElementById('eagle-response');
    responseDiv.innerHTML = `<div class="error-message">❌ ${escapeHtml(message)}</div>`;
    resultsDiv.style.display = 'block';
}

function showLoadingState(message) {
    const resultsDiv = document.getElementById('eagle-results');
    const responseDiv = document.getElementById('eagle-response');
    responseDiv.innerHTML = `<div class="loading-state">⏳ ${message}</div>`;
    resultsDiv.style.display = 'block';
}

// Copy results to clipboard
function copyResults() {
    const responseDiv = document.getElementById('eagle-response');
    const text = responseDiv.innerText;
    navigator.clipboard.writeText(text).then(() => {
        evToast('Copied.', { key: 'eagle' });
    }).catch(err => {
        console.error('Copy failed:', err);
        evToast("Couldn't copy. Try again.", { kind: 'error', key: 'eagle' });
    });
}

// Save results as text file
function saveResults() {
    const responseDiv = document.getElementById('eagle-response');
    const text = responseDiv.innerText;
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `eagle-ai-analysis-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
}

// Capture current frame from video or canvas
function captureCurrentFrame() {
    const adjustedCanvas = getAdjustedCanvas({ cropToSquare: true });
    if (!adjustedCanvas) return null;
    return adjustedCanvas.toDataURL('image/jpeg', 0.9);
}

function getCurrentAdjustments() {
    if (typeof adjustments !== 'undefined' && adjustments) return adjustments;
    return { r: 100, g: 100, b: 100, brightness: 100, contrast: 100, saturation: 100, rotate: 0, flipH: 1, flipV: 1 };
}

function getSourceElement() {
    const photo = document.getElementById('staticPhoto');
    const video = document.getElementById('remoteVideo');
    if (photo && photo.style.display !== 'none') return photo;
    return video;
}

function getSourceDimensions(source) {
    if (!source) return null;
    if (source.tagName === 'IMG') {
        const w = source.naturalWidth || source.width || 1920;
        const h = source.naturalHeight || source.height || 1080;
        return { width: w, height: h };
    }
    if (source.tagName === 'VIDEO') {
        if (source.videoWidth > 0 && source.videoHeight > 0) {
            return { width: source.videoWidth, height: source.videoHeight };
        }
    }
    return null;
}

function applyRgbAdjustments(canvas, adj) {
    if (!canvas) return;
    const rMul = (adj.r ?? 100) / 100;
    const gMul = (adj.g ?? 100) / 100;
    const bMul = (adj.b ?? 100) / 100;
    if (rMul === 1 && gMul === 1 && bMul === 1) return;

    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = img.data;
    for (let i = 0; i < data.length; i += 4) {
        data[i] = Math.min(255, data[i] * rMul);
        data[i + 1] = Math.min(255, data[i + 1] * gMul);
        data[i + 2] = Math.min(255, data[i + 2] * bMul);
    }
    ctx.putImageData(img, 0, 0);
}

function drawAdjustedSourceToCanvas(source, width, height) {
    const adj = getCurrentAdjustments();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');

    ctx.filter = `brightness(${adj.brightness ?? 100}%) contrast(${adj.contrast ?? 100}%) saturate(${adj.saturation ?? 100}%)`;
    ctx.save();
    ctx.translate(width / 2, height / 2);
    const radians = ((adj.rotate ?? 0) * Math.PI) / 180;
    ctx.rotate(radians);
    ctx.scale(adj.flipH ?? 1, adj.flipV ?? 1);
    ctx.drawImage(source, -width / 2, -height / 2, width, height);
    ctx.restore();
    ctx.filter = 'none';

    applyRgbAdjustments(canvas, adj);
    return canvas;
}

function getAdjustedCanvas({ cropToSquare } = {}) {
    const source = getSourceElement();
    const dims = getSourceDimensions(source);
    if (!source || !dims) return null;

    const baseCanvas = drawAdjustedSourceToCanvas(source, dims.width, dims.height);
    if (!cropToSquare) return baseCanvas;

    const size = Math.min(dims.width, dims.height);
    const cropped = document.createElement('canvas');
    cropped.width = size;
    cropped.height = size;
    const ctx = cropped.getContext('2d');
    ctx.drawImage(
        baseCanvas,
        (dims.width - size) / 2,
        (dims.height - size) / 2,
        size,
        size,
        0,
        0,
        size,
        size
    );
    return cropped;
}


/* ---- Color themes (themes.css). Choice is per device; the host can lock it for the room. ---- */
const THEME_IDS = ['objective-blue', 'micro-pink', 'chlorophyll-green'];
let themesLocked = false;
function applyTheme(id) {
    if (!THEME_IDS.includes(id)) id = 'objective-blue';
    if (id === 'objective-blue') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', id);
    document.querySelectorAll('.theme-dot, .theme-option').forEach(d => d.setAttribute('aria-checked', String(d.dataset.themeId === id)));
}
function setTheme(id) {
    if (themesLocked && !isAdmin) return;
    applyTheme(id);
    try { localStorage.setItem('eagleTheme', id); } catch (e) { /* private mode: keep for this visit only */ }
}
function setThemesLocked(locked) {
    themesLocked = !!locked;
    const lockedForMe = themesLocked && !isAdmin;
    const picker = document.getElementById('themePicker');
    if (picker) picker.classList.toggle('is-locked', lockedForMe);
    const msg = document.getElementById('themeLockedMsg'); if (msg) msg.style.display = lockedForMe ? 'block' : 'none';
    // A locked student sees the default theme; their saved choice is kept and comes back on unlock.
    let saved = null; try { saved = localStorage.getItem('eagleTheme'); } catch (e) { }
    applyTheme(lockedForMe ? 'objective-blue' : (saved || 'objective-blue'));
    document.querySelectorAll('.theme-dot, .theme-option').forEach(d => { d.disabled = lockedForMe; });
    const oh = document.getElementById('themeOptionsHint'); if (oh) oh.style.display = lockedForMe ? 'block' : 'none';
}
function toggleThemesLock() {
    if (!isAdmin) return;
    const locked = document.getElementById('checkLockThemes').checked;
    socket.emit('admin_set_themes_locked', { room: currentRoomID, key: currentAdminKey, locked: locked });
}
(function initThemes() {
    let saved = null; try { saved = localStorage.getItem('eagleTheme'); } catch (e) { }
    applyTheme(saved || 'objective-blue');
})();


/* ---- Colorblind symbols (setting saved per device; toggle sits next to "Draw Color") ---- */
function applySymbolsMode(on) {
    if (on) document.documentElement.setAttribute('data-symbols', 'on');
    else document.documentElement.removeAttribute('data-symbols');
    document.querySelectorAll('.js-symbols-toggle').forEach(t => { t.checked = !!on; });
}
function setSymbolsMode(on) {
    applySymbolsMode(on);
    try { localStorage.setItem('eagleSymbols', on ? 'on' : 'off'); } catch (e) { /* private mode: keep for this visit */ }
}
(function initSymbols() {
    let s = null; try { s = localStorage.getItem('eagleSymbols'); } catch (e) { }
    applySymbolsMode(s === 'on');
})();

/* ---- Range slider fill: the filled part of every slider track is drawn from --pct ---- */
function syncRangeFill(el) {
    const min = Number(el.min) || 0, max = Number(el.max) || 100;
    el.style.setProperty('--pct', ((el.value - min) / (max - min) * 100) + '%');
}
document.addEventListener('input', (e) => { if (e.target && e.target.matches && e.target.matches('input[type=range]')) syncRangeFill(e.target); }, true);
document.querySelectorAll('input[type=range]').forEach(syncRangeFill);


// ── Messages ──────────────────────────────────
// In-page messages instead of browser pop-ups, same look as the host page.
// info goes away by itself, warn after a while, error and instructor messages stay until closed.
// A key replaces the older message about the same thing.
const EV_TOAST_ICONS = { info: 'info', warn: 'warning', error: 'error', message: 'campaign' };
function evToast(msg, opts = {}) {
    const kind = opts.kind || 'info';
    const box = document.getElementById('ev-toasts');
    if (!box) return;
    if (opts.key) box.querySelectorAll('.ev-toast').forEach(t => { if (t.dataset.key === opts.key) t.remove(); });
    const el = document.createElement('div');
    el.className = `ev-toast is-${kind}`;
    el.setAttribute('role', kind === 'error' || kind === 'message' ? 'alert' : 'status');
    if (opts.key) el.dataset.key = opts.key;
    const icon = document.createElement('span');
    icon.className = 'material-icons'; icon.setAttribute('aria-hidden', 'true');
    icon.textContent = EV_TOAST_ICONS[kind] || 'info';
    const body = document.createElement('div');
    body.className = 'ev-toast-text';
    if (opts.title) { const t = document.createElement('strong'); t.className = 'ev-toast-title'; t.textContent = opts.title; body.appendChild(t); }
    body.appendChild(document.createTextNode(msg)); // instructor text is shown as text only
    const close = document.createElement('button');
    close.className = 'ev-toast-close'; close.setAttribute('aria-label', 'Close message');
    close.innerHTML = '<span class="material-icons" aria-hidden="true">close</span>';
    close.addEventListener('click', () => el.remove());
    el.append(icon, body, close);
    box.appendChild(el);
    while (box.children.length > 3) box.firstElementChild.remove();
    const ms = kind === 'info' ? 4000 : kind === 'warn' ? 8000 : 0;
    if (ms) setTimeout(() => el.remove(), ms);
}

// Dialog in place of confirm(); resolves true when the main button is pressed
function evConfirm({ title, text, ok = 'OK', cancel = 'Cancel', danger = false }) {
    return new Promise(resolve => {
        const dlg = document.getElementById('ev-dialog');
        if (!dlg) return resolve(false);
        const okBtn = document.getElementById('ev-dialog-ok');
        const cancelBtn = document.getElementById('ev-dialog-cancel');
        const back = document.activeElement;
        document.getElementById('ev-dialog-title').textContent = title;
        document.getElementById('ev-dialog-text').textContent = text || '';
        okBtn.textContent = ok;
        okBtn.classList.toggle('btn-danger', danger);
        cancelBtn.textContent = cancel;
        cancelBtn.hidden = cancel === null;
        const done = (val) => {
            dlg.classList.remove('open');
            okBtn.onclick = cancelBtn.onclick = dlg.onclick = null;
            document.removeEventListener('keydown', onKey);
            if (back && back.focus) back.focus();
            resolve(val);
        };
        const onKey = (e) => { if (e.key === 'Escape' && cancel !== null) done(false); };
        okBtn.onclick = () => done(true);
        cancelBtn.onclick = () => done(false);
        dlg.onclick = (e) => { if (e.target === dlg && cancel !== null) done(false); };
        document.addEventListener('keydown', onKey);
        dlg.classList.add('open');
        (cancel === null ? okBtn : cancelBtn).focus();
    });
}

// The session is over for this student: stop the video, say why, then go home
function endWithMessage(title, text) {
    if (livekitRoom) { try { livekitRoom.disconnect(); } catch (e) { /* already gone */ } }
    if (socket) { try { socket.disconnect(); } catch (e) { /* already gone */ } }
    evConfirm({ title, text, ok: 'Back to home', cancel: null }).then(() => leaveSession());
}
