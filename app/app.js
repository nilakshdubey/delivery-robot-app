const API_BASE = "http://127.0.0.1:8000";
const ACCOUNT_KEY = "campusCourier.account";
const THEME_KEY = "campusCourier.theme";
const PERMISSIONS_KEY = "campusCourier.permissions";
const SVG_NS = "http://www.w3.org/2000/svg";

const accountGate = document.querySelector("#account-gate");
const dashboard = document.querySelector("#dashboard");
const accountForm = document.querySelector("#account-form");
const pickupSelect = document.querySelector("#pickup-id");
const dropSelect = document.querySelector("#drop-id");
const photoInput = document.querySelector("#reference-photo");
const photoReady = document.querySelector("#photo-ready");
const previewCard = document.querySelector("#preview-card");
const uploadZone = document.querySelector("#upload-zone");
const watchDelivery = document.querySelector("#watch-delivery");
const scanState = document.querySelector("#scan-state");
const campusMap = document.querySelector("#campus-map");
const mapViewport = document.querySelector("#map-viewport");

const MAP_POINTS = {
  main_gate: [72, 258],
  library: [220, 110],
  student_center: [220, 252],
  engineering: [362, 105],
  science: [438, 208],
  cafeteria: [354, 300],
  dorm_a: [520, 292],
  delivery_hub: [555, 115],
};

let account = null;
let locationContext = null;
let previewUrl = null;
let lastCreatedDelivery = null;
let waypointData = [];
let edgeData = [];
let blockedEdges = new Set();
let routePreview = null;
let routeRequestVersion = 0;
let robotState = null;
let deliveryData = [];
let selectedDeliveryId = "";
let pollTimer = null;
let mapSelectionMode = "pickup";
let mapScale = 1;
let mapTranslateX = 0;
let mapTranslateY = 0;
let mapPanStart = null;
let mapDidPan = false;
let suppressWaypointClick = false;
let routePreviewTimer = null;
let permissionState = { location: "not-asked", photos: "not-asked" };
let onboardingPhoto = null;
let permissionReturnToDashboard = false;
let authMode = "create";
let savedAccounts = {};
let permissionFlowMode = "onboarding";
let pendingPermissionAction = null;
const permissionPromptedThisSession = { location: false, photos: false };

async function apiRequest(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, options);
  let body = {};
  try {
    body = await response.json();
  } catch {
    // Network and static-file errors may not contain a JSON response.
  }
  if (!response.ok) throw new Error(body.detail || `Request failed (${response.status})`);
  return body;
}

function canonicalEdge(first, second) {
  return [first, second].sort().join("::");
}

function formatDuration(seconds) {
  const wholeSeconds = Math.max(0, Math.ceil(Number(seconds) || 0));
  const minutes = Math.floor(wholeSeconds / 60);
  const remainder = wholeSeconds % 60;
  return minutes ? `${minutes}m ${String(remainder).padStart(2, "0")}s` : `${remainder}s`;
}

function estimatedSeconds(route) {
  // Keep the same simple fallback as backend.eta for older API responses.
  return Number.isFinite(Number(route.estimated_seconds))
    ? Number(route.estimated_seconds)
    : Math.ceil(Number(route.total_weight) * 8 + 30);
}

function applyMapTransform() {
  mapViewport.setAttribute("transform", `translate(${mapTranslateX} ${mapTranslateY}) scale(${mapScale})`);
}

function mapPointFromClient(clientX, clientY) {
  const point = campusMap.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  return point.matrixTransform(campusMap.getScreenCTM().inverse());
}

function clampMapPan() {
  if (mapScale <= 1) {
    mapTranslateX = (640 * (1 - mapScale)) / 2;
    mapTranslateY = (360 * (1 - mapScale)) / 2;
    return;
  }
  mapTranslateX = Math.max(640 * (1 - mapScale), Math.min(0, mapTranslateX));
  mapTranslateY = Math.max(360 * (1 - mapScale), Math.min(0, mapTranslateY));
}

function zoomMap(factor, anchorX = 320, anchorY = 180) {
  const nextScale = Math.max(0.75, Math.min(2.75, mapScale * factor));
  const ratio = nextScale / mapScale;
  mapTranslateX = anchorX - (anchorX - mapTranslateX) * ratio;
  mapTranslateY = anchorY - (anchorY - mapTranslateY) * ratio;
  mapScale = nextScale;
  clampMapPan();
  applyMapTransform();
}

function resetMapView() {
  mapScale = 1;
  mapTranslateX = 0;
  mapTranslateY = 0;
  applyMapTransform();
}

document.querySelector("#zoom-in").addEventListener("click", () => zoomMap(1.2));
document.querySelector("#zoom-out").addEventListener("click", () => zoomMap(1 / 1.2));
document.querySelector("#reset-map-view").addEventListener("click", resetMapView);

campusMap.addEventListener("wheel", (event) => {
  event.preventDefault();
  const anchor = mapPointFromClient(event.clientX, event.clientY);
  zoomMap(event.deltaY < 0 ? 1.12 : 1 / 1.12, anchor.x, anchor.y);
}, { passive: false });

campusMap.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest(".map-waypoint")) return;
  const point = mapPointFromClient(event.clientX, event.clientY);
  mapPanStart = { x: point.x, y: point.y, tx: mapTranslateX, ty: mapTranslateY };
  mapDidPan = false;
  campusMap.setPointerCapture(event.pointerId);
});

campusMap.addEventListener("pointermove", (event) => {
  if (!mapPanStart) return;
  const point = mapPointFromClient(event.clientX, event.clientY);
  const dx = point.x - mapPanStart.x;
  const dy = point.y - mapPanStart.y;
  if (Math.abs(dx) + Math.abs(dy) > 3) mapDidPan = true;
  mapTranslateX = mapPanStart.tx + dx;
  mapTranslateY = mapPanStart.ty + dy;
  clampMapPan();
  applyMapTransform();
});

function finishMapPan() {
  if (!mapPanStart) return;
  mapPanStart = null;
  if (mapDidPan) {
    suppressWaypointClick = true;
    window.setTimeout(() => { suppressWaypointClick = false; }, 0);
  }
}
campusMap.addEventListener("pointerup", finishMapPan);
campusMap.addEventListener("pointercancel", finishMapPan);

for (const button of document.querySelectorAll(".mode-button")) {
  button.addEventListener("click", () => {
    mapSelectionMode = button.dataset.mode;
    for (const candidate of document.querySelectorAll(".mode-button")) {
      const active = candidate === button;
      candidate.classList.toggle("active", active);
      candidate.setAttribute("aria-pressed", String(active));
    }
    const label = mapSelectionMode === "pickup" ? "Pickup" : "Drop-off";
    document.querySelector("#map-selection-status").textContent = `Click a waypoint to set ${label}. Drag to pan; use the wheel or controls to zoom.`;
  });
}

function setTheme(theme) {
  const selectedTheme = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = selectedTheme;
  try { localStorage.setItem(THEME_KEY, selectedTheme); } catch { /* Theme still works for this page. */ }
  const light = selectedTheme === "light";
  for (const toggle of document.querySelectorAll("[data-theme-toggle]")) {
    toggle.querySelector(".theme-label").textContent = light ? "Dark mode" : "Light mode";
    toggle.querySelector(".theme-icon").textContent = light ? "◐" : "☼";
    toggle.setAttribute("aria-label", `Switch to ${light ? "dark" : "light"} mode`);
  }
  document.querySelector('meta[name="theme-color"]').content = light ? "#F4F7FB" : "#0B101B";
}

function loadTheme() {
  let saved = "dark";
  try { saved = localStorage.getItem(THEME_KEY) || "dark"; } catch { /* Use the default theme. */ }
  setTheme(saved);
}

for (const toggle of document.querySelectorAll("[data-theme-toggle]")) toggle.addEventListener("click", () => {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});

function showAccountGate() {
  account = null;
  dashboard.hidden = true;
  accountGate.hidden = false;
  document.querySelector("#permission-modal").hidden = true;
  document.querySelector("#account-username").focus();
}

function savePermissions() { try { localStorage.setItem(PERMISSIONS_KEY, JSON.stringify(permissionState)); } catch {} }
function saveAccounts() { try { localStorage.setItem("campusCourier.accounts", JSON.stringify(savedAccounts)); return true; } catch { return false; } }
function persistCurrentPermissions() {
  if (!account) return;
  account.permissions = permissionState;
  account.photosPermission = permissionState.photos;
  if (permissionState.locationContext) account.location_context = permissionState.locationContext;
  savedAccounts[account.username] = account;
  try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account)); } catch {}
  saveAccounts(); savePermissions(); refreshPermissionSummary();
}
function requestLocationForAction(onGranted) {
  if (permissionState.location === "granted") { onGranted?.(); return; }
  if (permissionPromptedThisSession.location) return;
  permissionPromptedThisSession.location = true;
  pendingPermissionAction = onGranted || null;
  permissionFlowMode = "jit-location";
  document.querySelector("#permission-modal").hidden = false;
  showPermissionStep("location");
}
function requestPhotosForAction() {
  if (permissionState.photos === "granted") { photoInput.click(); return; }
  if (permissionPromptedThisSession.photos) return;
  permissionPromptedThisSession.photos = true;
  pendingPermissionAction = () => photoInput.click();
  permissionFlowMode = "jit-photos";
  document.querySelector("#permission-modal").hidden = false;
  showPermissionStep("photos");
}
function finishJustInTimePermission(granted) {
  const nextAction = pendingPermissionAction;
  pendingPermissionAction = null;
  document.querySelector("#permission-modal").hidden = true;
  permissionFlowMode = "onboarding";
  persistCurrentPermissions();
  if (granted) nextAction?.();
}
function selectAuthMode(mode) {
  authMode = mode;
  const create = mode === "create";
  document.querySelector("#create-tab").classList.toggle("active", create);
  document.querySelector("#login-tab").classList.toggle("active", !create);
  document.querySelector("#create-tab").setAttribute("aria-selected", String(create));
  document.querySelector("#login-tab").setAttribute("aria-selected", String(!create));
  document.querySelector("#nickname-field").hidden = !create;
  document.querySelector("#account-display-name").required = false;
  document.querySelector("#auth-submit").innerHTML = `${create ? "Create Account" : "Log In"} <span aria-hidden="true">→</span>`;
  document.querySelector("#auth-switch-hint").hidden = true;
  document.querySelector("#account-error").textContent = "";
}
function refreshPermissionSummary() {
  const label = (value) => ({ granted: "Allowed", denied: "Denied", skipped: "Skipped", unavailable: "Unavailable", "not-asked": "Not set" })[value] || "Not set";
  const summary = document.querySelector("#permission-status-summary");
  if (summary) summary.textContent = `Location: ${label(permissionState.location)} · Photos: ${label(permissionState.photos)}${permissionState.photoName ? ` · Reference selected: ${permissionState.photoName}` : ""}`;
}
function showPermissionStep(step) {
  accountForm.hidden = true;
  const panel = document.querySelector("#permission-step"); panel.hidden = false;
  const locationStep = step === "location";
  document.querySelector("#permission-counter").textContent = locationStep ? "STEP 1 OF 2" : "STEP 2 OF 2";
  document.querySelector("#permission-title").textContent = locationStep ? "Share delivery location context?" : "Allow device photos for face recognition?";
  document.querySelector("#permission-copy").textContent = locationStep ? "Your location is used only as optional delivery context. Campus pickup and drop-off are still selected manually." : "Choose a recipient reference photo from your device. The app will not open a live camera stream.";
  document.querySelector("#location-permission-actions").hidden = !locationStep;
  document.querySelector("#photos-permission-actions").hidden = locationStep;
}
function finishPermissionFlow() {
  account.photosPermission = permissionState.photos;
  account.permissions = permissionState;
  if (permissionState.locationContext) account.location_context = permissionState.locationContext;
  if (onboardingPhoto) account.reference_photo = permissionState.photoData || "";
  savedAccounts[account.username] = account;
  saveAccounts();
  savePermissions(); refreshPermissionSummary();
  document.querySelector("#permission-modal").hidden = true;
  if (permissionReturnToDashboard) { permissionReturnToDashboard = false; document.querySelector("#account-settings").hidden = false; return; }
  try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account)); } catch {}
  enterDashboard(account);
}
function beginPermissionFlow(returnToDashboard = false) {
  permissionReturnToDashboard = returnToDashboard;
  permissionFlowMode = "onboarding";
  if (returnToDashboard) document.querySelector("#account-settings").hidden = true;
  document.querySelector("#permission-modal").hidden = false;
  showPermissionStep("location");
}
document.querySelector("#allow-location").addEventListener("click", () => {
  if (permissionFlowMode === "jit-location") {
    if (!navigator.geolocation) { permissionState.location = "denied"; finishJustInTimePermission(false); return; }
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      permissionState.location = "granted";
      permissionState.locationContext = { latitude: Number(coords.latitude.toFixed(5)), longitude: Number(coords.longitude.toFixed(5)) };
      locationContext = permissionState.locationContext;
      finishJustInTimePermission(true);
    }, () => { permissionState.location = "denied"; finishJustInTimePermission(false); }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
    return;
  }
  const done = (status, context = null) => { permissionState.location = status; permissionState.locationContext = context; locationContext = context; savePermissions(); showPermissionStep("photos"); };
  if (!navigator.geolocation) { done("unavailable"); return; }
  navigator.geolocation.getCurrentPosition(({coords}) => done("granted", {latitude:Number(coords.latitude.toFixed(5)), longitude:Number(coords.longitude.toFixed(5))}), (error) => done(error.code === error.PERMISSION_DENIED ? "denied" : "unavailable"), {timeout:10000, maximumAge:60000});
});
document.querySelector("#skip-location").addEventListener("click", () => {
  permissionState.location = "skipped"; locationContext = null;
  if (permissionFlowMode === "jit-location") { finishJustInTimePermission(false); return; }
  savePermissions(); showPermissionStep("photos");
});
document.querySelector("#allow-photos").addEventListener("click", () => {
  permissionState.photos = "granted"; permissionState.photoName = ""; permissionState.photoData = ""; onboardingPhoto = null;
  if (permissionFlowMode === "jit-photos") { finishJustInTimePermission(true); return; }
  finishPermissionFlow();
});
document.querySelector("#skip-photos").addEventListener("click", () => {
  permissionState.photos = "skipped"; permissionState.photoName = ""; permissionState.photoData = ""; onboardingPhoto = null;
  if (permissionFlowMode === "jit-photos") { finishJustInTimePermission(false); return; }
  finishPermissionFlow();
});
document.querySelector("#update-permissions").addEventListener("click", () => beginPermissionFlow(true));
document.querySelector("#create-tab").addEventListener("click", () => selectAuthMode("create"));
document.querySelector("#login-tab").addEventListener("click", () => selectAuthMode("login"));
document.querySelector("#switch-to-create").addEventListener("click", () => selectAuthMode("create"));
document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !document.querySelector("#permission-modal").hidden) { event.preventDefault(); (document.querySelector("#location-permission-actions").hidden ? document.querySelector("#skip-photos") : document.querySelector("#skip-location")).click(); } });

function enterDashboard(savedAccount) {
  account = savedAccount;
  accountGate.hidden = true;
  dashboard.hidden = false;
  document.querySelector("#account-handle").textContent = `@${account.username}`;
  document.querySelector("#account-avatar").textContent = (account.display_name || account.username).slice(0, 1).toUpperCase();
  document.querySelector("#account-menu-button").title = account.display_name || account.username;
  refreshPermissionSummary();
  startDashboard();
}

function restoreAccount() {
  let savedAccount = null;
  try { savedAccount = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || "null"); } catch { savedAccount = null; }
  try { savedAccounts = JSON.parse(localStorage.getItem("campusCourier.accounts") || "{}") || {}; } catch { savedAccounts = {}; }
  if (savedAccount?.username && !savedAccounts[savedAccount.username]) savedAccounts[savedAccount.username] = savedAccount;
  if (savedAccount?.permissions) permissionState = savedAccount.permissions;
  else try { permissionState = JSON.parse(localStorage.getItem(PERMISSIONS_KEY) || "null") || permissionState; } catch {}
  if (savedAccount && typeof savedAccount.username === "string") enterDashboard(savedAccount);
  else showAccountGate();
}

accountForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const error = document.querySelector("#account-error");
  const username = document.querySelector("#account-username").value.trim().toLowerCase();
  const displayName = document.querySelector("#account-display-name").value.trim();
  const accounts = Object.fromEntries(Object.entries(savedAccounts).map(([key,value]) => [key.toLowerCase(), value]));
  if (!/^[a-z0-9._-]{3,20}$/.test(username)) {
    error.textContent = "Use 3–20 characters: letters, numbers, dots, underscores, or hyphens.";
    return;
  }
  if (authMode === "create" && accounts[username]) { error.textContent = "That username is already taken on this device. Try logging in."; return; }
  if (authMode === "login" && !accounts[username]) { error.textContent = "No saved account with that username."; document.querySelector("#auth-switch-hint").hidden = false; return; }
  const newAccount = authMode === "create" ? { username, display_name: displayName, permissions: { location: "not-asked", photos: "not-asked" } } : accounts[username];
  if (authMode === "create") { savedAccounts[username] = newAccount; if (!saveAccounts()) { error.textContent = "Could not save account in this browser."; return; } }
  error.textContent = "";
  account = newAccount;
  permissionPromptedThisSession.location = false;
  permissionPromptedThisSession.photos = false;
  permissionState = account.permissions || { location: "not-asked", photos: "not-asked" };
  document.querySelector("#account-display-name").value = account.display_name || "";
  beginPermissionFlow(false);
});

document.querySelector("#account-signout").addEventListener("click", () => {
  try { localStorage.removeItem(ACCOUNT_KEY); } catch { /* Continue to account setup. */ }
  accountForm.reset();
  document.querySelector("#account-error").textContent = "";
  showAccountGate();
});
document.querySelector("#account-menu-button").addEventListener("click", () => {
  const settings = document.querySelector("#account-settings");
  settings.hidden = !settings.hidden;
  refreshPermissionSummary();
});

function setFormMessage(message, tone = "") {
  const element = document.querySelector("#form-message");
  element.textContent = message;
  element.className = `form-message ${tone}`.trim();
}

function waypointName(id) {
  return waypointData.find((point) => point.id === id)?.name || id || "Unknown";
}

function fillWaypointSelect(select) {
  select.replaceChildren(new Option("Choose a waypoint", ""));
  for (const point of waypointData) select.add(new Option(point.name, point.id));
}

async function loadMapData() {
  try {
    const [waypoints, edges, blocked] = await Promise.all([
      apiRequest("/waypoints"), apiRequest("/edges"), apiRequest("/edges/blocked"),
    ]);
    waypointData = waypoints;
    edgeData = edges;
    blockedEdges = new Set(blocked.blocked_edges.map(([a, b]) => canonicalEdge(a, b)));
    fillWaypointSelect(pickupSelect);
    fillWaypointSelect(dropSelect);
    pickupSelect.value = "main_gate";
    dropSelect.value = "delivery_hub";
    renderBlockedEdges();
    drawMap();
  } catch (error) {
    document.querySelector("#blocked-edge-list").textContent = `Campus map could not load: ${error.message}`;
    setFormMessage(`Could not load campus routing data: ${error.message}`, "error");
  }
}

function svgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function drawMap() {
  const groups = ["map-roads", "map-trail", "map-route", "map-blocked", "map-waypoints", "map-rover"];
  for (const id of groups) document.getElementById(id).replaceChildren();

  for (const edge of edgeData) {
    const [x1, y1] = MAP_POINTS[edge.from] || [0, 0];
    const [x2, y2] = MAP_POINTS[edge.to] || [0, 0];
    const line = svgElement("line", { x1, y1, x2, y2, class: "map-road" });
    document.querySelector("#map-roads").append(line);
    if (blockedEdges.has(canonicalEdge(edge.from, edge.to))) {
      document.querySelector("#map-blocked").append(svgElement("line", { x1, y1, x2, y2, class: "map-road blocked" }));
    } else if (routePreview && routePreview.path.some((id, index, path) => index < path.length - 1 && canonicalEdge(id, path[index + 1]) === canonicalEdge(edge.from, edge.to))) {
      document.querySelector("#map-route").append(svgElement("line", { x1, y1, x2, y2, class: "map-road active" }));
    }
  }

  const trail = robotState?.breadcrumb_trail || [];
  if (trail.length > 1) {
    const points = trail.map((id) => MAP_POINTS[id]).filter(Boolean).map(([x, y]) => `${x},${y}`).join(" ");
    document.querySelector("#map-trail").append(svgElement("polyline", { points, class: "map-trail-line" }));
  }

  const selected = new Set([pickupSelect.value, dropSelect.value].filter(Boolean));
  for (const point of waypointData) {
    const [cx, cy] = MAP_POINTS[point.id] || [0, 0];
    const group = svgElement("g", {
      class: `map-waypoint ${selected.has(point.id) ? "selected" : ""}`,
      role: "button",
      tabindex: "0",
      "aria-label": `${point.name}. Click to set ${mapSelectionMode === "pickup" ? "pickup" : "drop-off"}.`,
    });
    const roadDetails = edgeData
      .filter((edge) => edge.from === point.id || edge.to === point.id)
      .map((edge) => {
        const other = edge.from === point.id ? edge.to : edge.from;
        const state = blockedEdges.has(canonicalEdge(edge.from, edge.to)) ? "blocked" : "open";
        return `${waypointName(other)}: ${edge.weight} units, ${state}`;
      });
    const tooltip = svgElement("title");
    tooltip.textContent = `${point.name}\nConnected roads: ${roadDetails.join("; ") || "none"}`;
    group.append(tooltip);
    if (selected.has(point.id)) group.append(svgElement("circle", { cx, cy, r: 13, class: "waypoint-halo" }));
    group.append(svgElement("circle", { cx, cy, r: 6 }));
    const label = svgElement("text", { x: cx + 10, y: cy - 9 });
    label.textContent = point.name;
    group.append(label);
    group.addEventListener("click", () => {
      if (!suppressWaypointClick) requestLocationForAction(() => selectWaypoint(point.id));
    });
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        requestLocationForAction(() => selectWaypoint(point.id));
      }
    });
    document.querySelector("#map-waypoints").append(group);
  }

  const current = robotState?.current_waypoint;
  if (current && MAP_POINTS[current]) {
    const [cx, cy] = MAP_POINTS[current];
    const marker = svgElement("g", { class: "rover-marker" });
    marker.append(svgElement("circle", { cx, cy, r: 9 }));
    const title = svgElement("text", { x: cx + 13, y: cy + 4 });
    title.textContent = "ROVER";
    marker.append(title);
    document.querySelector("#map-rover").append(marker);
  }
}

function selectWaypoint(waypointId) {
  if (mapSelectionMode === "pickup") pickupSelect.value = waypointId;
  else dropSelect.value = waypointId;
  const label = mapSelectionMode === "pickup" ? "Pickup" : "Drop-off";
  document.querySelector("#map-selection-status").textContent = `${label} set to ${waypointName(waypointId)}. Click another waypoint or change selection mode.`;
  routePreview = null;
  updateCreateButton();
  drawMap();
  scheduleRoutePreview();
}

function scheduleRoutePreview() {
  routeRequestVersion += 1;
  if (routePreviewTimer) clearTimeout(routePreviewTimer);
  routePreview = null;
  if (!pickupSelect.value || !dropSelect.value) {
    document.querySelector("#route-summary").textContent = "Choose pickup and drop-off, then preview a route.";
    document.querySelector("#route-eta").textContent = "";
    document.querySelector("#route-cost").textContent = "";
    drawMap();
    updateCreateButton();
    return;
  }
  document.querySelector("#route-summary").textContent = "Updating route for current road conditions…";
  document.querySelector("#route-eta").textContent = "";
  document.querySelector("#route-cost").textContent = "";
  drawMap();
  routePreviewTimer = window.setTimeout(previewRoute, 180);
}

async function previewRoute() {
  const start = pickupSelect.value;
  const destination = dropSelect.value;
  if (!start || !destination) {
    setFormMessage("Choose both pickup and drop-off waypoints before previewing.", "error");
    return;
  }
  const requestVersion = ++routeRequestVersion;
  try {
    const result = await apiRequest("/routes/shortest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start, destination }),
    });
    if (requestVersion !== routeRequestVersion) return;
    routePreview = result;
    document.querySelector("#route-summary").textContent = routePreview.path.map(waypointName).join(" → ");
    document.querySelector("#route-eta").textContent = `Est. ~${formatDuration(estimatedSeconds(routePreview))}`;
    document.querySelector("#route-cost").textContent = `${routePreview.total_weight} units`;
    drawMap();
    updateCreateButton();
    setFormMessage("Route preview uses the currently open campus edges.", "success");
  } catch (error) {
    if (requestVersion !== routeRequestVersion) return;
    routePreview = null;
    document.querySelector("#route-summary").textContent = error.message;
    document.querySelector("#route-eta").textContent = "";
    document.querySelector("#route-cost").textContent = "";
    drawMap();
    updateCreateButton();
    setFormMessage(`Route preview failed: ${error.message}`, "error");
  }
}

document.querySelector("#preview-route").addEventListener("click", previewRoute);
pickupSelect.addEventListener("change", () => { routePreview = null; drawMap(); updateCreateButton(); scheduleRoutePreview(); });
dropSelect.addEventListener("change", () => { routePreview = null; drawMap(); updateCreateButton(); scheduleRoutePreview(); });

function renderBlockedEdges() {
  const list = document.querySelector("#blocked-edge-list");
  list.replaceChildren();
  for (const edge of edgeData) {
    const key = canonicalEdge(edge.from, edge.to);
    const isBlocked = blockedEdges.has(key);
    const label = document.createElement("label");
    label.className = `edge-row ${isBlocked ? "is-blocked" : ""}`;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isBlocked;
    checkbox.setAttribute("aria-label", `${isBlocked ? "Unblock" : "Block"} ${waypointName(edge.from)} to ${waypointName(edge.to)}`);
    const name = document.createElement("span");
    name.className = "edge-name";
    name.textContent = `${waypointName(edge.from)} ↔ ${waypointName(edge.to)}`;
    const weight = document.createElement("span");
    weight.className = "edge-weight";
    weight.textContent = `${edge.weight} units`;
    checkbox.addEventListener("change", async () => {
      checkbox.disabled = true;
      try {
        await apiRequest(`/edges/${checkbox.checked ? "block" : "unblock"}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ start: edge.from, end: edge.to }),
        });
        if (checkbox.checked) blockedEdges.add(key);
        else blockedEdges.delete(key);
        routePreview = null;
        updateCreateButton();
        renderBlockedEdges();
        drawMap();
        if (pickupSelect.value && dropSelect.value) await previewRoute();
      } catch (error) {
        checkbox.checked = !checkbox.checked;
        setFormMessage(`Could not update road: ${error.message}`, "error");
      } finally {
        checkbox.disabled = false;
      }
    });
    label.append(checkbox, name, weight);
    list.append(label);
  }
  drawMap();
}

async function refreshEdges() {
  try {
    const [edges, blocked] = await Promise.all([apiRequest("/edges"), apiRequest("/edges/blocked")]);
    edgeData = edges;
    blockedEdges = new Set(blocked.blocked_edges.map(([a, b]) => canonicalEdge(a, b)));
    renderBlockedEdges();
    scheduleRoutePreview();
  } catch (error) {
    setFormMessage(`Could not refresh road closures: ${error.message}`, "error");
  }
}
document.querySelector("#refresh-edges").addEventListener("click", refreshEdges);

function setPhotoReady(isReady) {
  photoReady.classList.toggle("ready", isReady);
  photoReady.lastChild.textContent = isReady ? "Reference Photo Ready" : "Photo needed";
}

function updatePhotoPreview(file) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  if (!file) {
    previewUrl = null;
    previewCard.hidden = true;
    uploadZone.hidden = false;
    setPhotoReady(false);
    updateCreateButton();
    return;
  }
  previewUrl = URL.createObjectURL(file);
  document.querySelector("#photo-preview").src = previewUrl;
  document.querySelector("#photo-name").textContent = file.name;
  previewCard.hidden = false;
  uploadZone.hidden = true;
  setPhotoReady(true);
  updateCreateButton();
}
photoInput.addEventListener("change", () => {
  const photo = photoInput.files[0];
  updatePhotoPreview(photo);
  if (!photo || !account) return;
  permissionState.photos = "granted";
  permissionState.photoName = photo.name;
  persistCurrentPermissions();
});
document.querySelector("#remove-photo").addEventListener("click", () => {
  photoInput.value = "";
  updatePhotoPreview(null);
});

function updateCreateButton() {
  const recipient = document.querySelector("#recipient-name").value.trim();
  const validRoute = routePreview && pickupSelect.value !== dropSelect.value;
  document.querySelector("#create-delivery").disabled = !(pickupSelect.value && dropSelect.value && recipient && photoInput.files.length > 0 && account && validRoute);
}
pickupSelect.addEventListener("change", updateCreateButton);
dropSelect.addEventListener("change", updateCreateButton);
for (const select of [pickupSelect, dropSelect]) {
  const openPicker = () => {
    if (typeof select.showPicker === "function") {
      try { select.showPicker(); } catch { select.focus(); }
    } else select.focus();
  };
  select.addEventListener("pointerdown", (event) => {
    if (permissionState.location === "granted") return;
    event.preventDefault();
    requestLocationForAction(openPicker);
  });
  select.addEventListener("keydown", (event) => {
    if (permissionState.location === "granted" || ![" ", "ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    requestLocationForAction(openPicker);
  });
}
document.querySelector("#recipient-name").addEventListener("input", updateCreateButton);

uploadZone.addEventListener("click", (event) => {
  if (permissionState.photos === "granted") return;
  event.preventDefault();
  event.stopPropagation();
  requestPhotosForAction();
});

document.querySelector("#location-button").addEventListener("click", () => {
  const status = document.querySelector("#location-status");
  status.textContent = "Waiting for location permission…";
  requestLocationForAction(() => {
    status.textContent = `Shared for context: ${locationContext.latitude}, ${locationContext.longitude}. Choose campus waypoints manually.`;
  });
});

async function attachReferencePhoto(deliveryId) {
  const photo = photoInput.files[0];
  if (!photo) throw new Error("Choose the recipient reference photo first.");
  const form = new FormData();
  form.append("image", photo);
  return apiRequest(`/deliveries/${encodeURIComponent(deliveryId)}/reference-face`, { method: "POST", body: form });
}

document.querySelector("#create-delivery").addEventListener("click", async () => {
  const form = document.querySelector("#create-delivery").form;
  const recipient = document.querySelector("#recipient-name").value.trim();
  if (!pickupSelect.value || !dropSelect.value || !recipient || !photoInput.files.length) {
    setFormMessage("Choose both waypoints, enter a recipient, and select a reference photo.", "error");
    return;
  }
  if (pickupSelect.value === dropSelect.value) {
    setFormMessage("Pickup and drop-off must be different waypoints.", "error");
    return;
  }
  const button = document.querySelector("#create-delivery");
  button.disabled = true;
  document.querySelector("#retry-attach").hidden = true;
  setFormMessage("Preparing the job and attaching its reference photo…");
  try {
    const delivery = await apiRequest("/deliveries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pickup_id: pickupSelect.value,
        drop_id: dropSelect.value,
        recipient_name: recipient,
        created_by: account.username,
        location_context: locationContext,
      }),
    });
    lastCreatedDelivery = delivery;
    try {
      await attachReferencePhoto(delivery.delivery_id);
    } catch (error) {
      document.querySelector("#retry-attach").hidden = false;
      await refreshJobs();
      selectDelivery(delivery.delivery_id);
      setFormMessage(`Job ${delivery.delivery_id} was created but the photo could not attach: ${error.message}. Retry before dispatch.`, "error");
      return;
    }
    routePreview = { path: delivery.path, total_weight: delivery.total_weight };
    routePreview.estimated_seconds = delivery.estimated_seconds;
    document.querySelector("#route-summary").textContent = routePreview.path.map(waypointName).join(" → ");
    document.querySelector("#route-eta").textContent = `Est. ~${formatDuration(estimatedSeconds(routePreview))}`;
    document.querySelector("#route-cost").textContent = `${routePreview.total_weight} units`;
    drawMap();
    await refreshJobs();
    selectDelivery(delivery.delivery_id);
    await refreshDeliveryStatus(delivery.delivery_id);
    setFormMessage(`${delivery.delivery_id} is ready. Reference Photo Ready; the backend can now dispatch it.`, "success");
    document.querySelector("#recipient-name").value = "";
    photoInput.value = "";
    updatePhotoPreview(null);
    startPolling();
  } catch (error) {
    setFormMessage(`Could not prepare delivery: ${error.message}`, "error");
  } finally {
    updateCreateButton();
  }
});

document.querySelector("#retry-attach").addEventListener("click", async () => {
  if (!lastCreatedDelivery || !photoInput.files.length) return;
  const button = document.querySelector("#retry-attach");
  button.disabled = true;
  try {
    await attachReferencePhoto(lastCreatedDelivery.delivery_id);
    button.hidden = true;
    await refreshJobs();
    selectDelivery(lastCreatedDelivery.delivery_id);
    await refreshDeliveryStatus(lastCreatedDelivery.delivery_id);
    setFormMessage("Reference Photo Ready — attached to the delivery.", "success");
    photoInput.value = "";
    updatePhotoPreview(null);
    startPolling();
  } catch (error) {
    setFormMessage(`Photo attachment failed: ${error.message}`, "error");
  } finally {
    button.disabled = false;
    updateCreateButton();
  }
});

function renderJobs(jobs) {
  const list = document.querySelector("#jobs-list");
  const previousSelection = selectedDeliveryId;
  watchDelivery.replaceChildren(new Option("Choose a delivery", ""));
  list.replaceChildren();
  if (jobs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "No delivery jobs yet. Prepare one to start.";
    list.append(empty);
    return;
  }
  for (const job of [...jobs].reverse()) {
    watchDelivery.add(new Option(`${job.delivery_id} · ${job.recipient_name}`, job.delivery_id));
    const row = document.createElement("div");
    row.className = "job-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `Watch ${job.delivery_id}, recipient ${job.recipient_name}`);
    const mark = document.createElement("span");
    mark.className = "job-mark";
    mark.textContent = "↗";
    const copy = document.createElement("div");
    copy.className = "job-copy";
    const recipient = document.createElement("strong");
    recipient.textContent = job.recipient_name;
    const details = document.createElement("span");
    details.textContent = `${job.delivery_id} · ${waypointName(job.pickup_id)} → ${waypointName(job.drop_id)} · @${job.created_by || "unknown"}`;
    const eta = document.createElement("span");
    eta.className = "job-eta";
    eta.textContent = `Est. ~${formatDuration(estimatedSeconds(job))} · ${job.total_weight} units`;
    const status = document.createElement("span");
    status.className = `job-status ${job.reference_face_ready ? "ready" : ""}`;
    status.textContent = job.reference_face_ready ? "PHOTO READY" : "PHOTO NEEDED";
    copy.append(recipient, details, eta);
    row.append(mark, copy, status);
    row.addEventListener("click", () => selectDelivery(job.delivery_id));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectDelivery(job.delivery_id); }
    });
    list.append(row);
  }
  if (previousSelection && [...watchDelivery.options].some((option) => option.value === previousSelection)) {
    watchDelivery.value = previousSelection;
  }
}

async function refreshJobs() {
  try {
    deliveryData = await apiRequest("/deliveries");
    renderJobs(deliveryData);
  }
  catch (error) {
    const message = document.createElement("p");
    message.className = "empty-state";
    message.textContent = `Could not load deliveries: ${error.message}`;
    document.querySelector("#jobs-list").replaceChildren(message);
  }
}
document.querySelector("#refresh-jobs").addEventListener("click", refreshJobs);

function selectDelivery(deliveryId) {
  selectedDeliveryId = deliveryId;
  watchDelivery.value = deliveryId;
  document.querySelector("#scan-job").textContent = deliveryId || "No delivery selected";
  if (!deliveryId) return;
  refreshDeliveryStatus(deliveryId);
  startPolling();
}
watchDelivery.addEventListener("change", () => selectDelivery(watchDelivery.value));

function renderScan(delivery) {
  const status = delivery.scan_status || "waiting";
  scanState.className = `scan-status ${status}`;
  const title = document.querySelector("#scan-status");
  const detail = document.querySelector("#scan-detail");
  if (status === "scanning") {
    title.textContent = "Scanning via Rover Camera";
    detail.textContent = "The rover backend is comparing the captured face with this delivery’s reference.";
  } else if (status === "matched") {
    title.textContent = "Face Matched — Compartment Unlocked / Delivered";
    detail.textContent = "The backend confirmed a match for this delivery.";
  } else if (status === "mismatch") {
    title.textContent = "Face Mismatch — Retry Scan";
    detail.textContent = "The rover can submit another camera scan. The reference photo remains attached.";
  } else {
    title.textContent = "Waiting for Rover Scan";
    detail.textContent = delivery.reference_face_ready
      ? "Reference Photo Ready. Waiting for the rover camera at the drop-off."
      : "A reference photo must be attached before the rover reaches the drop-off.";
  }
  document.querySelector("#scan-updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

async function refreshDeliveryStatus(deliveryId) {
  if (!deliveryId) return;
  try { renderScan(await apiRequest(`/deliveries/${encodeURIComponent(deliveryId)}`)); }
  catch (error) {
    document.querySelector("#scan-status").textContent = "Waiting for Rover Scan";
    document.querySelector("#scan-detail").textContent = `Backend status unavailable: ${error.message}`;
  }
}

function stageDotColor(stage) {
  const dot = document.querySelector("#stage-dot");
  dot.className = "stage-dot";
  if (stage === "Delivered") dot.classList.add("delivered");
  else if (stage === "Verifying Recipient") dot.classList.add("verifying");
  else if (stage === "To Pickup" || stage === "To Drop-off") dot.classList.add("moving");
}

function renderTelemetry(state) {
  robotState = state;
  const stage = state.stage || "Idle";
  document.querySelector("#rover-stage").textContent = stage;
  stageDotColor(stage);
  document.querySelector("#current-waypoint").textContent = state.current_waypoint ? waypointName(state.current_waypoint) : "—";
  document.querySelector("#position-name").textContent = state.current_waypoint ? waypointName(state.current_waypoint) : "No rover position reported";
  document.querySelector("#position-id").textContent = state.current_waypoint || "Awaiting telemetry";
  const battery = Number.isFinite(Number(state.battery_percent)) ? Number(state.battery_percent) : null;
  document.querySelector("#battery-level").textContent = battery === null ? "—" : String(battery);
  document.querySelector("#battery-bar").style.width = `${Math.max(0, Math.min(100, battery || 0))}%`;
  document.querySelector("#active-delivery").textContent = state.active_delivery || "None";
  const activeJob = deliveryData.find((job) => job.delivery_id === state.active_delivery);
  document.querySelector("#active-delivery-note").textContent = activeJob
    ? `Est. ~${formatDuration(estimatedSeconds(activeJob))} · ${activeJob.total_weight} units`
    : state.active_delivery ? "Reported by rover backend" : "No active job reported";
  const trail = Array.isArray(state.breadcrumb_trail) ? state.breadcrumb_trail : [];
  document.querySelector("#breadcrumb-count").textContent = String(trail.length);
  document.querySelector("#trail-updated").textContent = `Refreshed ${new Date().toLocaleTimeString()}`;
  const trailList = document.querySelector("#breadcrumb-list");
  trailList.replaceChildren();
  if (!trail.length) {
    const item = document.createElement("li");
    item.textContent = "Awaiting rover telemetry…";
    trailList.append(item);
  } else {
    for (const waypoint of trail) {
      const item = document.createElement("li");
      item.textContent = waypointName(waypoint);
      trailList.append(item);
    }
  }
  document.querySelector("#telemetry-seen").textContent = `Refreshed ${new Date().toLocaleTimeString()}`;
  drawMap();
}

async function refreshTelemetry() {
  const connection = document.querySelector(".connection");
  try {
    const state = await apiRequest("/robot/status");
    renderTelemetry(state);
    connection.classList.remove("offline");
    document.querySelector("#connection-label").textContent = "Backend connected";
  } catch (error) {
    connection.classList.add("offline");
    document.querySelector("#connection-label").textContent = "Backend unavailable";
    document.querySelector("#telemetry-seen").textContent = "Waiting for backend connection";
  }
}
document.querySelector("#refresh-telemetry").addEventListener("click", refreshTelemetry);

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    refreshTelemetry();
    refreshJobs();
    if (selectedDeliveryId) refreshDeliveryStatus(selectedDeliveryId);
  }, 3500);
}

async function startDashboard() {
  await Promise.all([loadMapData(), refreshTelemetry(), refreshJobs()]);
  updateCreateButton();
  if (pickupSelect.value && dropSelect.value) previewRoute();
  startPolling();
  try { await apiRequest("/health"); }
  catch { document.querySelector("#connection-label").textContent = "Backend unavailable"; }
}

loadTheme();
restoreAccount();
