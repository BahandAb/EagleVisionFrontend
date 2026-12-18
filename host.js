/* ─────────────────────────────────────────────
   EagleVision – Host Page  (host.js)  · Dec 18 messages + live status
   ───────────────────────────────────────────── */

// ── State ────────────────────────────────────
let socket            = null;
let livekitRoom       = null;
let cameraStream      = null;
let canvasStream      = null;
let sessionCode       = '';
let adminKey          = '';
let hostPassword      = ''; // host access password; the server checks it again when hosting starts
let hostSecret        = ''; // from the server, lets this host reconnect to its own session
let roster            = [];          // [{id, name}]
let animFrameId       = null;

// Crop/framing state — always represents a SQUARE region of the source
// video, in normalized source-fraction terms: (cx,cy) is the center, size
// is the square's side length as a fraction of min(sourceWidth,
// sourceHeight). Defaults to the full centered square so students never
// see a stretched feed even if the host never adjusts framing — most
// microscope cameras aren't natively square (or even 16:9).
//
// #host-canvas is a direct-manipulation view: it always shows exactly this
// crop region, filled edge to edge — the same thing students see. Panning
// and pinch-zooming act straight on that view (content follows the finger,
// like a photos app), not on a separate outline drawn over a fixed backdrop
// — the earlier outline-over-static-view design read as "unresponsive"
// because the visible image itself never moved.
let cropRect      = { cx: 0.5, cy: 0.5, size: 1.0 };
let framingMode   = false;
let lastFrameSize = null; // { vw, vh } native source dimensions from the last drawn frame

// ── DOM refs (populated after DOMContentLoaded) ──
let videoEl, canvasEl, ctx;

const BACKEND = 'https://api.eaglevision.dev';

// ── Init ─────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  videoEl     = document.getElementById('preview-video');
  canvasEl    = document.getElementById('host-canvas');
  ctx         = canvasEl.getContext('2d');

  // ── Access gate ──
  const gateSubmit = document.getElementById('btn-gate-submit');
  const gateInput  = document.getElementById('gate-password-input');

  async function submitGate() {
    const password = gateInput.value.trim();
    if (!password) return;
    gateSubmit.disabled = true;
    gateSubmit.textContent = 'Checking…';
    try {
      const res = await fetch(`${BACKEND}/api/host-access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json();
      if (data.success) {
        hostPassword = password;
        document.getElementById('gate-screen').style.display = 'none';
        document.getElementById('setup-screen').style.display = 'flex';
        sessionCode = generateCode();
        document.getElementById('session-code-display').textContent = sessionCode;
        populateCameras();
      } else {
        const err = document.getElementById('gate-error');
        err.textContent = data.error || 'Incorrect password.';
        err.style.display = 'block';
        gateInput.value = '';
        gateInput.focus();
      }
    } catch {
      const err = document.getElementById('gate-error');
      err.textContent = 'Could not reach server. Try again.';
      err.style.display = 'block';
    }
    gateSubmit.disabled = false;
    gateSubmit.textContent = 'Continue';
  }

  gateSubmit.addEventListener('click', submitGate);
  gateInput.addEventListener('keydown', e => { if (e.key === 'Enter') submitGate(); });

  document.getElementById('btn-regen').addEventListener('click', regenerateCode);
  document.getElementById('btn-start').addEventListener('click', startSession);
  document.getElementById('btn-end').addEventListener('click', endSession);
  document.getElementById('end-cancel').addEventListener('click', closeEndDialog);
  document.getElementById('end-confirm').addEventListener('click', confirmEndSession);
  document.getElementById('end-dialog').addEventListener('click', e => { if (e.target.id === 'end-dialog') closeEndDialog(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeEndDialog(); });
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.getElementById('camera-select').addEventListener('change', onCameraChange);
  document.getElementById('resolution-select').addEventListener('change', onResolutionChange);

  // Activity bar navigation
  document.querySelectorAll('.ab-btn[data-panel]').forEach(btn => {
    btn.addEventListener('click', () => showHostPanel(btn.dataset.panel));
  });

  // Session camera switcher (in controls panel)
  document.getElementById('session-camera-select').addEventListener('change', e => {
    switchCamera(e.target.value);
  });

  // Fullscreen listener
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) {
      document.getElementById('workspace').style.background = 'var(--black)';
    }
  });

  // Backdrop tap closes panel on mobile
  document.getElementById('panel-backdrop').addEventListener('click', closeMobilePanel);

  // Crop drag
  initCropDrag();
});

// ── Code helpers ──────────────────────────────
function generateCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += Math.floor(Math.random() * 10);
  return code;
}

function regenerateCode() {
  sessionCode = generateCode();
  document.getElementById('session-code-display').textContent = sessionCode;
}

// ── Camera helpers ────────────────────────────
async function populateCameras() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showSetupError("This browser can't use the camera here. Open eaglevision.dev/host in Chrome or Safari.");
  }
  try {
    // Ask for the back camera first: phones then hand over their main rear camera,
    // and the permission prompt is for the camera the host will actually use.
    let tmp;
    try {
      tmp = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    } catch (e) {
      tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }
    const t0 = tmp.getVideoTracks()[0];
    const grantedId = t0 && t0.getSettings ? t0.getSettings().deviceId : '';
    tmp.getTracks().forEach(t => t.stop());

    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter(d => d.kind === 'videoinput');

    const sel  = document.getElementById('camera-select');
    const ssel = document.getElementById('session-camera-select');
    sel.innerHTML  = '';
    ssel.innerHTML = '';
    cams.forEach((cam, i) => {
      const label = cam.label || `Camera ${i + 1}`;
      [sel, ssel].forEach(s => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = label;
        s.appendChild(opt);
      });
    });

    const mainId = pickMainCamera(cams, grantedId);
    if (mainId) { sel.value = mainId; ssel.value = mainId; }

    await startPreview();
  } catch (err) {
    showSetupError(cameraErrorText(err));
  }
}

// Default camera: the phone's main back camera. The host can still pick another one.
//  - Android Chrome names cameras "camera2 0, facing back", "camera2 2, facing back"...;
//    the lowest-numbered back camera (usually 0) is the main one.
//  - iPhone/iPad name it "Back Camera" (the others are "Back Ultra Wide Camera" etc.).
//  - Otherwise use the camera the browser gave for the back-camera request, or the first one.
function pickMainCamera(cams, grantedId) {
  if (!cams.length) return '';
  const lower = c => (c.label || '').toLowerCase();

  const android = cams
    .map(c => ({ c, m: lower(c).match(/camera\s*2?\s*(\d+)\s*,\s*facing back/) }))
    .filter(x => x.m)
    .sort((a, b) => Number(a.m[1]) - Number(b.m[1]));
  if (android.length) return android[0].c.deviceId;

  const ios = cams.find(c => lower(c) === 'back camera')
           || cams.find(c => /^back camera\b/.test(lower(c)) && !/ultra|tele|dual|triple/.test(lower(c)));
  if (ios) return ios.deviceId;

  const backish = cams.filter(c => /back|rear|environment/.test(lower(c)));
  const granted = cams.find(c => c.deviceId === grantedId);
  if (backish.length) return (granted && backish.includes(granted) ? granted : backish[0]).deviceId;

  return (granted || cams[0]).deviceId;
}

async function startPreview() {
  if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());

  const [w, h] = getResolution();
  const deviceId = document.getElementById('camera-select').value;
  const constraints = {
    video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: w }, height: { ideal: h } },
    audio: false
  };
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
    videoEl.srcObject = cameraStream;
    watchCamera(cameraStream);
    hideSetupError();
  } catch (err) {
    showSetupError(cameraErrorText(err));
  }
}

async function onCameraChange() { await startPreview(); }
async function onResolutionChange() { await startPreview(); }

async function switchCamera(deviceId) {
  if (!deviceId) return;
  if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
  const [w, h] = getResolution();
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: w }, height: { ideal: h } },
      audio: false
    });
    videoEl.srcObject = cameraStream;
    watchCamera(cameraStream);
    setFeed(true);
  } catch (err) {
    console.warn('Camera switch failed:', err);
    setFeed(false);
    toast(cameraErrorText(err), { kind: 'error', key: 'camera', action: { label: 'Try again', fn: () => restartCamera() } });
  }
}

// The camera can stop on its own: the phone locks, another app takes it, or it's unplugged.
// (Our own track.stop() calls don't fire "ended".)
function watchCamera(stream) {
  const track = stream && stream.getVideoTracks()[0];
  if (!track) return;
  track.addEventListener('ended', () => {
    if (!cameraStream || cameraStream.getVideoTracks()[0] !== track) return; // replaced on purpose
    if (document.getElementById('session-screen').style.display !== 'flex') {
      showSetupError('The camera stopped. Pick a camera from the list to turn it back on.');
      return;
    }
    setFeed(false);
    if (document.visibilityState === 'visible') restartCamera();
  });
}

async function restartCamera() {
  const deviceId = document.getElementById('session-camera-select').value
                || document.getElementById('camera-select').value;
  toast('The camera stopped. Turning it back on…', { kind: 'warn', key: 'camera' });
  await switchCamera(deviceId);
  if (cameraLive()) toast('The camera is back on.', { kind: 'info', key: 'camera' });
}

function cameraLive() {
  const t = cameraStream && cameraStream.getVideoTracks()[0];
  return !!t && t.readyState === 'live';
}

// Plain words for camera errors: what went wrong and what to do
function cameraErrorText(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return "Camera access is blocked. Allow the camera for eaglevision.dev in your browser's site settings, then reload this page.";
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No camera was found on this device.';
  if (name === 'OverconstrainedError') return "That camera isn't available any more. Pick another one from the camera list.";
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return 'The camera is busy. Close other apps or tabs that use it (camera app, video calls), then try again.';
  }
  return "The camera didn't start (" + errText(err) + ').';
}

function getResolution() {
  const val = document.getElementById('resolution-select').value;
  return val.split('x').map(Number);
}

// ── Session start ─────────────────────────────
async function startSession() {
  const code = document.getElementById('session-code-display').textContent.trim();
  if (!code || code === '------') return showSetupError('Generate a session code first.');
  sessionCode = code;
  adminKey    = document.getElementById('admin-key-input').value.trim();

  if (!cameraLive()) return showSetupError('The camera is off. Pick a camera from the list, then start again.');
  hideSetupError();

  // Feed Quality options are square (e.g. 720x720) to match the square
  // viewport students see it in — w and h are always equal here.
  const [w, h] = getResolution();
  canvasEl.width  = w;
  canvasEl.height = h;
  canvasEl.style.aspectRatio = `${w}/${h}`;

  document.getElementById('setup-screen').style.display  = 'none';
  document.getElementById('session-screen').style.display = 'flex';
  document.body.classList.add('in-session');   // hides the app install card while teaching
  document.getElementById('hdr-code').textContent = sessionCode;

  startRenderLoop();
  renderLiveState();
  requestWakeLock();
  connectSocket();
}

// ── Render loop ───────────────────────────────
// #host-canvas always shows the current crop region (cropRect), filled
// edge to edge — exactly what's captured and published. The host's own
// view and what students see are the same image, so pan/pinch feels like
// directly manipulating the feed instead of dragging an outline over an
// unrelated backdrop.
function startRenderLoop() {
  const draw = () => {
    if (!videoEl.videoWidth) { animFrameId = requestAnimationFrame(draw); return; }

    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    lastFrameSize = { vw, vh };

    const minDim = Math.min(vw, vh);
    const sizePx = cropRect.size * minDim;
    const sx = Math.max(0, Math.min(vw - sizePx, cropRect.cx * vw - sizePx / 2));
    const sy = Math.max(0, Math.min(vh - sizePx, cropRect.cy * vh - sizePx / 2));

    const cw = canvasEl.width, ch = canvasEl.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(videoEl, sx, sy, sizePx, sizePx, 0, 0, cw, ch);

    animFrameId = requestAnimationFrame(draw);
  };
  animFrameId = requestAnimationFrame(draw);

  canvasStream = canvasEl.captureStream(30);
}

// ── Socket.IO ─────────────────────────────────
let socketEverConnected = false;
let socketDownTimer     = null;
let socketErrors        = 0;
let endingSession       = false;

function connectSocket() {
  socket = io(BACKEND, { transports: ['websocket'] });

  socket.on('connect', () => {
    clearTimeout(socketDownTimer);
    if (socketEverConnected && live.socket !== 'ok') toast('Back in touch with the server.', { kind: 'info', key: 'socket' });
    else clearToast('socket');
    socketEverConnected = true;
    socketErrors = 0;
    live.socket = 'ok';
    renderLiveState();
    // Also runs after a reconnect: the server needs to know this page is the host again.
    // That reply does NOT restart a video connection that's still working (see host_registered).
    socket.emit('register_host', { room: sessionCode, key: adminKey, password: hostPassword, hostSecret });
  });

  socket.on('disconnect', reason => {
    if (endingSession) return;
    live.socket = 'wait';
    renderLiveState();
    // Short blips are normal on phones; only say something if it lasts
    clearTimeout(socketDownTimer);
    socketDownTimer = setTimeout(() => {
      if (live.socket === 'ok') return;
      toast("Lost touch with the server. The video may still reach students, but the roster and buttons won't work until it reconnects. It keeps trying by itself.",
        { kind: 'warn', key: 'socket' });
    }, 6000);
    console.warn('Socket disconnected:', reason);
  });

  socket.on('host_registered', data => {
    if (data && data.host_secret) hostSecret = data.host_secret;
    clearToast('host-error');
    if (lkYielded) return; // another host page took the video over; wait for the host to tap Reconnect
    // After a server reconnect the video connection is usually still fine. Leave it alone
    // (restarting it is what used to cause the false "students can't see" warnings).
    if (livekitRoom && livekitRoom.state !== 'disconnected') {
      if (livekitRoom.state === 'connected') {
        ensurePublished(livekitRoom).then(() => setFeed(true)).catch(err => feedProblem(err));
      }
      return;
    }
    publishToLiveKit(data && data.token, data && data.livekit_url);
  });

  socket.on('roster_update', data => {
    // Backend sends the roster itself as { sid: { name, role } } (older code read data.roster,
    // which never existed, so the list and viewer count always stayed empty).
    const rosterObj = (data && data.roster) || data || {};
    roster = Object.entries(rosterObj)
      .filter(([id, info]) => id !== socket.id && (!info || info.role !== 'admin'))
      .map(([id, info]) => ({ id, name: (info && info.name) || id }));
    const viewersText = `${roster.length} viewer${roster.length !== 1 ? 's' : ''}`;
    document.getElementById('hdr-viewers-count').textContent = roster.length;
    document.getElementById('hdr-viewers').setAttribute('aria-label', viewersText);
    live.joined = roster.length;
    renderLiveState();
    renderRoster();
  });

  socket.on('connect_error', err => {
    live.socket = 'wait';
    renderLiveState();
    socketErrors++;
    console.warn('Socket error:', err.message);
    if (!socketEverConnected && socketErrors === 3) {
      toast("Can't reach the EagleVision server. Check the phone's internet connection. It keeps trying by itself.",
        { kind: 'error', key: 'socket' });
    }
  });

  // "Request Photo": the server asks the room for a photo; the host answers with the
  // current framed view, which switches every student to Photo Mode.
  socket.on('request_photo', () => {
    if (!canvasEl || !canvasEl.width) return;
    let img = canvasEl.toDataURL('image/jpeg', 0.75);
    if (img.length > 900000) img = canvasEl.toDataURL('image/jpeg', 0.5); // server message size limit is ~1 MB
    socket.emit('admin_broadcast_image', { room: sessionCode, image: img });
    toast('Photo sent. Students now see it in Photo Mode.', { kind: 'info', key: 'cmd' });
  });

  socket.on('host_error', data => {
    const msg = (data && data.message) ? data.message : '';
    console.warn('Host error:', msg);
    if (!(livekitRoom && livekitRoom.state === 'connected')) { live.video = 'bad'; renderLiveState(); }
    toast(hostErrorText(msg), { kind: 'error', key: 'host-error' });
  });
}

// What the server's refusal means and what to do about it
function hostErrorText(msg) {
  if (msg === 'Invalid session code') return "The server didn't accept this session code. End the session and start a new one.";
  if (msg === 'Host password required') return 'The server asked for the host password again. Reload this page and sign in again.';
  if (msg === 'This session code is already in use') return `Code ${sessionCode} is already being hosted somewhere else. End this session and start again with a new code.`;
  return msg ? `The server refused to start the session: ${msg}` : 'The server refused to start the session. End it and try again with a new code.';
}

// ── Live state ────────────────────────────────
// One place that knows what students can actually see. The pill on the video, the Status
// panel and the desktop badges all come from it, so they never disagree.
const live = {
  socket:   'wait',  // ok | wait
  video:    'wait',  // ok | wait | reconnecting | bad
  feed:     false,   // canvas track published to the video server
  watching: 0,       // students connected to the video
  joined:   0        // students in the roster
};

function setFeed(on) { live.feed = !!on; renderLiveState(); }

function renderLiveState() {
  const isLive = live.video === 'ok' && live.feed && cameraLive();

  // Pill on the video
  const pill = document.getElementById('live-pill');
  const pillText = document.getElementById('live-pill-text');
  if (pill && pillText) {
    let cls = 'is-wait', text = 'Connecting…';
    if (isLive) { cls = 'is-ok'; text = `Live · ${live.watching} watching`; }
    else if (live.video === 'bad') { cls = 'is-bad'; text = 'Not live'; }
    else if (live.video === 'ok' && !cameraLive()) { cls = 'is-bad'; text = 'Camera stopped'; }
    else if (live.video === 'reconnecting') { text = 'Reconnecting video…'; }
    pill.className = `live-pill ${cls}`;
    pillText.textContent = text;
  }

  // Status panel rows
  setRow('st-socket', live.socket === 'ok' ? 'ok' : 'wait',
    live.socket === 'ok' ? 'Connected' : (socketEverConnected ? 'Reconnecting…' : 'Connecting…'));
  const videoText = { ok: 'Connected', wait: 'Connecting…', reconnecting: 'Reconnecting…', bad: 'Not connected' }[live.video];
  setRow('st-video', live.video === 'reconnecting' ? 'wait' : live.video, videoText);
  if (isLive) setRow('st-feed', 'ok', 'Sending to students');
  else if (!cameraLive()) setRow('st-feed', 'bad', 'Camera stopped');
  else if (live.video === 'bad') setRow('st-feed', 'bad', 'Not sending');
  else setRow('st-feed', 'wait', live.feed ? 'Paused' : 'Not sent yet');
  const watchText = live.joined > live.watching ? `${live.watching} of ${live.joined} joined` : String(live.watching);
  setRow('st-watch', live.watching > 0 ? 'ok' : 'idle', watchText);

  // Desktop badges
  const bs = document.getElementById('badge-socket');
  if (bs) {
    bs.textContent = live.socket === 'ok' ? 'Server ✓' : 'Server: reconnecting';
    bs.className = `badge badge-socket${live.socket === 'ok' ? '' : ' err'}`;
  }
  const bl = document.getElementById('badge-lk');
  if (bl) {
    bl.textContent = isLive ? 'Video ✓' : (live.video === 'bad' ? 'Video ✗' : 'Video: connecting');
    bl.className = `badge badge-lk${isLive ? '' : ' err'}`;
  }
}

function setRow(id, state, text) {
  const row = document.getElementById(id);
  if (!row) return;
  row.className = `status-row is-${state}`;
  row.querySelector('.st-val').textContent = text;
}

// ── LiveKit ───────────────────────────────────
// Publishes the framed canvas feed. LiveKit resumes short drops by itself; a connection
// it can't resume (e.g. wifi to cellular) gets a fresh token from the server and
// publishes again. Retries show as "Reconnecting video…"; an error only appears once
// the retries have run out, with a Retry button.
let lkRetryTimer   = null;
let lkRetries      = 0;
let lkLastError    = '';
let lkWasLive      = false;   // to say "video is back" after a real outage
let lkYielded      = false;   // another host page took over this session's video
const LK_MAX_RETRIES = 5;

async function publishToLiveKit(token, url) {
  clearTimeout(lkRetryTimer);
  if (!token || !url) {
    lkLastError = "the server didn't send video connection details";
    live.video = 'reconnecting';
    renderLiveState();
    requestNewVideoToken();
    return;
  }
  // Leave any older video connection first, so the same host never shows up twice
  const old = livekitRoom;
  livekitRoom = null;
  if (old) { try { await old.disconnect(); } catch (e) { /* already gone */ } }

  const room = new LivekitClient.Room();
  livekitRoom = room;
  if (live.video !== 'reconnecting') live.video = 'wait';
  renderLiveState();

  const countViewers = () => { if (livekitRoom === room) { live.watching = room.participants.size; renderLiveState(); } };
  room.on(LivekitClient.RoomEvent.ParticipantConnected, countViewers);
  room.on(LivekitClient.RoomEvent.ParticipantDisconnected, countViewers);
  room.on(LivekitClient.RoomEvent.Reconnecting, () => {
    if (livekitRoom !== room) return;
    live.video = 'reconnecting';
    renderLiveState();
  });
  room.on(LivekitClient.RoomEvent.Reconnected, () => {
    if (livekitRoom !== room) return;
    live.video = 'ok';
    countViewers();
    ensurePublished(room).then(() => setFeed(true)).catch(err => feedProblem(err));
  });
  room.on(LivekitClient.RoomEvent.Disconnected, reason => {
    if (livekitRoom !== room) return; // replaced or ended on purpose
    live.watching = 0;
    live.feed = false;
    if (reason === LivekitClient.DisconnectReason.DUPLICATE_IDENTITY) {
      // Another host page joined the same video room and took over. Don't fight it
      // (retrying here makes the two pages knock each other off in a loop).
      lkYielded = true;
      live.video = 'bad';
      renderLiveState();
      toast('This session was opened on another device or tab, so this page stopped sending video. Close the other host page, then tap Reconnect.',
        { kind: 'error', key: 'video', action: { label: 'Reconnect', fn: retryVideoNow } });
      return;
    }
    live.video = 'reconnecting';
    renderLiveState();
    requestNewVideoToken();
  });

  try {
    await room.connect(url, token);
    if (livekitRoom !== room) return;
    await ensurePublished(room);
    if (lkWasLive && lkRetries > 0) toast('Video is back. Students can see the camera again.', { kind: 'info', key: 'video' });
    else clearToast('video');
    lkRetries = 0;
    lkWasLive = true;
    live.video = 'ok';
    live.feed = true;
    live.watching = room.participants.size;
    renderLiveState();
  } catch (err) {
    if (livekitRoom !== room) return;
    console.warn('LiveKit error:', err);
    lkLastError = errText(err);
    live.video = 'reconnecting';
    renderLiveState();
    requestNewVideoToken();
  }
}

// Publish the canvas track (what the host sees in the frame) unless it's already published
async function ensurePublished(room) {
  const track = canvasStream && canvasStream.getVideoTracks()[0];
  if (!track || track.readyState === 'ended') throw new Error('the camera feed is not running');
  if (isPublished(room)) return;
  await room.localParticipant.publishTrack(track, { source: LivekitClient.Track.Source.Camera, name: 'microscope' });
}

function isPublished(room) {
  const track = canvasStream && canvasStream.getVideoTracks()[0];
  return !!track && Array.from(room.localParticipant.videoTracks.values())
    .some(pub => pub.track && pub.track.mediaStreamTrack === track);
}

// Connected to the video server but the feed couldn't be sent
function feedProblem(err) {
  console.warn('Publish error:', err);
  setFeed(false);
  toast("Connected to the video server, but the camera feed couldn't be sent (" + errText(err) + '). Tap Retry. If it keeps failing, end the session and start again.',
    { kind: 'error', key: 'video', action: { label: 'Retry', fn: retryVideoNow } });
}

// Ask the server for a new video token (it answers with host_registered), a few times at most
function requestNewVideoToken() {
  clearTimeout(lkRetryTimer);
  if (lkRetries >= LK_MAX_RETRIES) {
    live.video = 'bad';
    renderLiveState();
    toast("Students can't see the camera: the video connection failed " + LK_MAX_RETRIES + ' times'
      + (lkLastError ? ` (${lkLastError})` : '') + ". Check the phone's internet, then tap Retry.",
      { kind: 'error', key: 'video', action: { label: 'Retry', fn: retryVideoNow } });
    return;
  }
  lkRetries++;
  lkRetryTimer = setTimeout(() => {
    if (socket && socket.connected) {
      socket.emit('register_host', { room: sessionCode, key: adminKey, password: hostPassword, hostSecret });
    }
    // If the socket is down, its own reconnect re-registers and brings a new token
  }, 2000 * lkRetries);
}

function retryVideoNow() {
  clearTimeout(lkRetryTimer);
  lkYielded = false;
  clearToast('video');
  lkRetries = 0;
  if (!cameraLive()) { restartCamera(); }
  if (livekitRoom && livekitRoom.state === 'connected') {
    ensurePublished(livekitRoom).then(() => setFeed(true)).catch(err => feedProblem(err));
    return;
  }
  if (livekitRoom) { const r = livekitRoom; livekitRoom = null; r.disconnect(); }
  live.video = 'reconnecting';
  renderLiveState();
  if (socket && socket.connected) {
    socket.emit('register_host', { room: sessionCode, key: adminKey, password: hostPassword, hostSecret });
  } else {
    toast('Waiting for the server connection. The video reconnects as soon as it is back.', { kind: 'warn', key: 'video' });
  }
}

function errText(err) { return (err && (err.message || err.name)) ? (err.message || err.name) : String(err); }

// ── Phone: keep the screen on, recover after the page was in the background ──
let wakeLock = null;
let hiddenAt = 0;

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (e) { /* not allowed (battery saver etc.); nothing to do */ }
}

function onVisibilityChange() {
  if (document.getElementById('session-screen').style.display !== 'flex' || endingSession) return;
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  requestWakeLock();
  if (!cameraLive()) { restartCamera(); return; }
  if (hiddenAt && Date.now() - hiddenAt > 3000) {
    toast("This page was in the background, so students saw a frozen picture. It's live again.", { kind: 'info', key: 'bg' });
  }
  hiddenAt = 0;
}

// ── Framing: pan (drag) + zoom (pinch / wheel) ─
// The crop is ALWAYS applied (defaulting to the full centered square) so
// the published feed is never stretched. "Adjust Framing" enables drag and
// pinch directly on #host-canvas — since the canvas always shows exactly
// the current crop region, dragging/pinching visibly pans and zooms the
// image itself in real time, like a photos app.
function toggleCrop() {
  framingMode = !framingMode;
  const ws = document.getElementById('workspace');
  ws.classList.toggle('framing-mode', framingMode);
  const btn = document.getElementById('btn-toggle-framing');
  if (btn) btn.textContent = framingMode ? 'Done Adjusting' : 'Adjust Framing (Pan/Zoom)';
}

function resetCrop() {
  cropRect = { cx: 0.5, cy: 0.5, size: 1.0 };
}

// srcPxPerScreenPx: converts an on-screen CSS-pixel delta into source-video
// pixels. #host-canvas always shows a sizePx-wide square of the source
// filling its on-screen width, so this ratio is exact and needs no
// separate letterbox transform to invert.
function srcPxPerScreenPx() {
  const { vw, vh } = lastFrameSize;
  const sizePx = cropRect.size * Math.min(vw, vh);
  const canvasRect = canvasEl.getBoundingClientRect();
  return sizePx / canvasRect.width;
}

// dxPx/dyPx is the finger/cursor's raw movement in source pixels. Content
// follows the finger (like Photos/Maps), so the viewport center moves the
// OPPOSITE way — dragging right reveals what was off-screen to the left.
function panBy(dxPx, dyPx, fromCrop) {
  const { vw, vh } = lastFrameSize;
  const minDim = Math.min(vw, vh);
  const sizePx = fromCrop.size * minDim;
  const cxPx = Math.max(sizePx / 2, Math.min(vw - sizePx / 2, fromCrop.cx * vw - dxPx));
  const cyPx = Math.max(sizePx / 2, Math.min(vh - sizePx / 2, fromCrop.cy * vh - dyPx));
  cropRect.cx = cxPx / vw;
  cropRect.cy = cyPx / vh;
}

function zoomTo(newSize) {
  const { vw, vh } = lastFrameSize;
  const minDim = Math.min(vw, vh);
  // 1.0 = fully zoomed out (the full centered square — already the largest
  // non-stretched square available). Floor keeps zoom-in from collapsing
  // to an unusably tiny region.
  cropRect.size = Math.max(0.08, Math.min(1.0, newSize));
  const sizePx = cropRect.size * minDim;
  const cxPx = Math.max(sizePx / 2, Math.min(vw - sizePx / 2, cropRect.cx * vw));
  const cyPx = Math.max(sizePx / 2, Math.min(vh - sizePx / 2, cropRect.cy * vh));
  cropRect.cx = cxPx / vw;
  cropRect.cy = cyPx / vh;
}

let panState   = null; // { startX, startY, startCrop }
let pinchState = null; // { startDist, startSize }

function touchDistance(touches) {
  return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
}

function initCropDrag() {
  const c = canvasEl;
  c.addEventListener('mousedown', onFrameMouseDown);
  document.addEventListener('mousemove', onFrameMouseMove);
  document.addEventListener('mouseup', onFrameMouseUp);
  c.addEventListener('wheel', onFrameWheel, { passive: false });
  c.addEventListener('touchstart', onFrameTouchStart, { passive: false });
  c.addEventListener('touchmove', onFrameTouchMove, { passive: false });
  c.addEventListener('touchend', onFrameTouchEnd);
  c.addEventListener('touchcancel', onFrameTouchEnd);
}

function removeCropDrag() {
  const c = canvasEl;
  c.removeEventListener('mousedown', onFrameMouseDown);
  document.removeEventListener('mousemove', onFrameMouseMove);
  document.removeEventListener('mouseup', onFrameMouseUp);
  c.removeEventListener('wheel', onFrameWheel);
  c.removeEventListener('touchstart', onFrameTouchStart);
  c.removeEventListener('touchmove', onFrameTouchMove);
  c.removeEventListener('touchend', onFrameTouchEnd);
  c.removeEventListener('touchcancel', onFrameTouchEnd);
}

function onFrameMouseDown(e) {
  if (!framingMode || !lastFrameSize) return;
  panState = { startX: e.clientX, startY: e.clientY, startCrop: { ...cropRect } };
  e.preventDefault();
}
function onFrameMouseMove(e) {
  if (!panState) return;
  const px = srcPxPerScreenPx();
  panBy((e.clientX - panState.startX) * px, (e.clientY - panState.startY) * px, panState.startCrop);
}
function onFrameMouseUp() { panState = null; }

function onFrameWheel(e) {
  if (!framingMode || !lastFrameSize) return;
  e.preventDefault();
  // Scroll/trackpad-pinch down = zoom out (larger crop); up = zoom in.
  zoomTo(cropRect.size * (e.deltaY > 0 ? 1.08 : 0.92));
}

function onFrameTouchStart(e) {
  if (!framingMode || !lastFrameSize) return;
  if (e.touches.length === 2) {
    panState = null;
    pinchState = { startDist: touchDistance(e.touches), startSize: cropRect.size };
  } else if (e.touches.length === 1) {
    pinchState = null;
    const t = e.touches[0];
    panState = { startX: t.clientX, startY: t.clientY, startCrop: { ...cropRect } };
  }
  e.preventDefault();
}
function onFrameTouchMove(e) {
  if (!framingMode || !lastFrameSize) return;
  if (e.touches.length === 2 && pinchState) {
    const dist = Math.max(touchDistance(e.touches), 1);
    // Fingers moving apart (dist grows) -> zoom in (smaller crop size).
    zoomTo(pinchState.startSize * (pinchState.startDist / dist));
  } else if (e.touches.length === 1 && panState) {
    const px = srcPxPerScreenPx();
    const t = e.touches[0];
    panBy((t.clientX - panState.startX) * px, (t.clientY - panState.startY) * px, panState.startCrop);
  }
  e.preventDefault();
}
function onFrameTouchEnd(e) {
  pinchState = null;
  if (e.touches.length === 1) {
    const t = e.touches[0];
    panState = { startX: t.clientX, startY: t.clientY, startCrop: { ...cropRect } };
  } else {
    panState = null;
  }
}

// ── Panel navigation ──────────────────────────
function showHostPanel(name) {
  const isMobile = window.innerWidth <= 640;
  const sidePanel = document.getElementById('side-panel');
  const backdrop  = document.getElementById('panel-backdrop');

  // Tapping the active panel on mobile toggles it closed
  const activeBtn = document.querySelector('.ab-btn.active');
  if (isMobile && activeBtn && activeBtn.dataset.panel === name && sidePanel.classList.contains('open')) {
    closeMobilePanel();
    return;
  }

  document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.ab-btn[data-panel]').forEach(b => b.classList.remove('active'));

  const panel = document.getElementById(`panel-${name}`);
  if (panel) panel.classList.add('active');
  const btn = document.querySelector(`.ab-btn[data-panel="${name}"]`);
  if (btn) btn.classList.add('active');

  if (isMobile) {
    sidePanel.classList.add('open');
    backdrop.classList.add('open');
  }
}

function closeMobilePanel() {
  document.getElementById('side-panel').classList.remove('open');
  document.getElementById('panel-backdrop').classList.remove('open');
}

// ── Roster ────────────────────────────────────
function renderRoster() {
  const body = document.getElementById('roster-body');
  if (!roster.length) {
    body.innerHTML = '<p class="host-hint">No students yet.</p>';
    return;
  }
  // Same look as the student roster: a dark list with a name and a KICK button per row
  body.innerHTML = '';
  const list = document.createElement('div');
  list.className = 'roster-list';
  roster.forEach(student => {
    const name = document.createElement('span');
    name.className = 'roster-name';
    name.textContent = student.name || student.id;   // typed by students, so text only

    const kick = document.createElement('button');
    kick.className = 'btn-kick';
    kick.textContent = 'KICK';
    kick.setAttribute('aria-label', `Remove ${student.name || 'student'}`);
    kick.addEventListener('click', () => kickUser(student.id, student.name));

    const div = document.createElement('div');
    div.className = 'roster-item';
    div.appendChild(name);
    div.appendChild(kick);
    list.appendChild(div);
  });
  body.appendChild(list);
}

// ── Admin commands ────────────────────────────
// Each button says whether it worked; if the server connection is down it says so
// instead of silently doing nothing.
function sendAdmin(event, payload, doneMsg) {
  if (!socket || !socket.connected) {
    toast("Not connected to the server right now, so that didn't go through. Wait for it to reconnect, then try again.", { kind: 'warn', key: 'cmd' });
    return false;
  }
  socket.emit(event, payload);
  if (doneMsg) toast(doneMsg, { kind: 'info', key: 'cmd' });
  return true;
}

function kickUser(studentId, name) {
  sendAdmin('kick_student', { room: sessionCode, key: adminKey, target_sid: studentId },
    `Removed ${name || 'the student'} from the session.`);
}

function triggerReturnLive() {
  sendAdmin('admin_return_live', { room: sessionCode, key: adminKey }, 'Students are back on the live feed.');
}

function triggerRequestPhoto() {
  // The confirmation comes when the photo is actually sent (request_photo handler)
  sendAdmin('admin_trigger_photo', { room: sessionCode, key: adminKey });
}

function setFollowMode() {
  sendAdmin('host_command', { code: sessionCode, adminKey, command: 'set_mode', mode: 'follow' }, 'Switched students to Follow Mode.');
}

function setBroadcastMode() {
  sendAdmin('host_command', { code: sessionCode, adminKey, command: 'set_mode', mode: 'broadcast' }, 'Switched students to Broadcast Mode.');
}

function clearAllScreens() {
  sendAdmin('admin_clear_all', { room: sessionCode, key: adminKey }, "Cleared every student's screen.");
}

function sendInstruction() {
  const input = document.getElementById('instruction-input');
  const text = input.value.trim();
  if (!text) { input.focus(); return; }
  if (sendAdmin('broadcast_instruction', { room: sessionCode, key: adminKey, message: text }, 'Instruction sent to students.')) {
    input.value = '';
  }
}

// ── Fullscreen ────────────────────────────────
function toggleFullscreen() {
  const ws = document.getElementById('workspace');
  if (!document.fullscreenElement) {
    if (!ws.requestFullscreen) {
      toast("This browser doesn't support fullscreen for the video. On iPhone, turn the phone sideways for a bigger view.", { kind: 'info', key: 'fs' });
      return;
    }
    ws.requestFullscreen().catch(err => {
      console.warn('Fullscreen error:', err);
      toast("Fullscreen didn't open in this browser.", { kind: 'info', key: 'fs' });
    });
  } else {
    document.exitFullscreen();
  }
}

// ── End session ───────────────────────────────
let endReturnFocus = null;

function endSession() {
  const dlg = document.getElementById('end-dialog');
  endReturnFocus = document.activeElement;
  dlg.classList.add('open');
  document.getElementById('end-cancel').focus();
}

function closeEndDialog() {
  const dlg = document.getElementById('end-dialog');
  if (!dlg.classList.contains('open')) return;
  dlg.classList.remove('open');
  if (endReturnFocus && endReturnFocus.focus) endReturnFocus.focus();
}

function confirmEndSession() {
  endingSession = true;
  if (socket) { socket.emit('end_session', { code: sessionCode, adminKey }); socket.disconnect(); }
  clearTimeout(lkRetryTimer);
  clearTimeout(socketDownTimer);
  if (livekitRoom) { const r = livekitRoom; livekitRoom = null; r.disconnect(); }
  if (animFrameId) cancelAnimationFrame(animFrameId);
  if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  window.location.href = '/';
}

// ── Messages ──────────────────────────────────
// In-page messages instead of browser pop-ups. info goes away by itself, warn after a
// while, error stays until closed. A key replaces the older message about the same thing.
// Warnings and errors are also listed in the Status panel with the time.
const TOAST_ICONS = { info: 'info', warn: 'warning', error: 'error' };

function toast(msg, opts = {}) {
  const kind = opts.kind || 'info';
  const box = document.getElementById('host-toasts');
  if (!box) return;
  if (opts.key) clearToast(opts.key);

  const el = document.createElement('div');
  el.className = `host-toast is-${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  if (opts.key) el.dataset.key = opts.key;

  const icon = document.createElement('span');
  icon.className = 'material-icons';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = TOAST_ICONS[kind] || 'info';

  const body = document.createElement('div');
  body.className = 'toast-text';
  body.textContent = msg;
  if (opts.action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = opts.action.label;
    btn.addEventListener('click', () => { el.remove(); opts.action.fn(); });
    body.appendChild(btn);
  }

  const close = document.createElement('button');
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Close message');
  close.innerHTML = '<span class="material-icons" aria-hidden="true">close</span>';
  close.addEventListener('click', () => el.remove());

  el.append(icon, body, close);
  box.appendChild(el);
  while (box.children.length > 3) box.firstElementChild.remove();

  const ms = kind === 'info' ? 4000 : kind === 'warn' ? 9000 : 0;
  if (ms) setTimeout(() => el.remove(), ms);
  if (kind !== 'info') logMessage(msg, kind);
}

function clearToast(key) {
  document.querySelectorAll('#host-toasts .host-toast').forEach(t => { if (t.dataset.key === key) t.remove(); });
}

function logMessage(msg, kind) {
  const log = document.getElementById('st-log');
  if (!log) return;
  const empty = log.querySelector('.host-hint');
  if (empty) empty.remove();
  const p = document.createElement('p');
  p.className = `log-item is-${kind}`;
  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  p.append(time, document.createTextNode(msg));
  log.prepend(p);
  while (log.children.length > 20) log.lastElementChild.remove();
}

// Kept for older callers
function showSessionError(msg) { toast(msg, { kind: 'error' }); }

function showSetupError(msg) {
  const el = document.getElementById('setup-error');
  el.textContent = msg;
  el.style.display = 'block';
}

function hideSetupError() {
  const el = document.getElementById('setup-error');
  if (el) el.style.display = 'none';
}
