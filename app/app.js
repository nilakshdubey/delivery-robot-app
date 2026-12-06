const API_BASE = ""; // The UI is served by FastAPI, so API calls use the same origin.

const deliveryForm = document.querySelector("#delivery-form");
const pickupSelect = document.querySelector("#pickup-id");
const dropSelect = document.querySelector("#drop-id");
const photoInput = document.querySelector("#reference-photo");
const photoReady = document.querySelector("#photo-ready");
const previewCard = document.querySelector("#preview-card");
const uploadZone = document.querySelector("#upload-zone");
const formMessage = document.querySelector("#form-message");
const retryAttachButton = document.querySelector("#retry-attach");
const watchDelivery = document.querySelector("#watch-delivery");
const scanState = document.querySelector(".scan-state");
const scanStatus = document.querySelector("#scan-status");
const scanDetail = document.querySelector("#scan-detail");
const roverStage = document.querySelector("#rover-stage");

let locationContext = null;
let lastCreatedDelivery = null;
let previewUrl = null;
let pollTimer = null;

async function apiRequest(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, options);
  let body = {};
  try {
    body = await response.json();
  } catch {
    // Some browser and network errors do not include a JSON response.
  }
  if (!response.ok) {
    throw new Error(body.detail || `Request failed (${response.status})`);
  }
  return body;
}

function setMessage(message, kind = "") {
  formMessage.textContent = message;
  formMessage.className = `form-message ${kind}`.trim();
}

function waypointOptions(select, waypoints) {
  select.replaceChildren(new Option("Choose a campus location", ""));
  for (const waypoint of waypoints) {
    select.add(new Option(waypoint.name, waypoint.id));
  }
}

async function loadWaypoints() {
  try {
    const waypoints = await apiRequest("/waypoints");
    waypointOptions(pickupSelect, waypoints);
    waypointOptions(dropSelect, waypoints);
    pickupSelect.value = "main_gate";
  } catch (error) {
    pickupSelect.replaceChildren(new Option("Campus map unavailable", ""));
    dropSelect.replaceChildren(new Option("Campus map unavailable", ""));
    setMessage(`Could not load campus locations: ${error.message}`, "error");
  }
}

function updatePhotoPreview(file) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  if (!file) {
    previewCard.hidden = true;
    uploadZone.hidden = false;
    photoReady.classList.remove("is-ready");
    photoReady.lastChild.textContent = "Photo needed";
    return;
  }
  previewUrl = URL.createObjectURL(file);
  document.querySelector("#photo-preview").src = previewUrl;
  document.querySelector("#photo-name").textContent = file.name;
  previewCard.hidden = false;
  uploadZone.hidden = true;
  photoReady.classList.add("is-ready");
  photoReady.lastChild.textContent = "Reference Photo Ready";
}

photoInput.addEventListener("change", () => updatePhotoPreview(photoInput.files[0]));
document.querySelector("#remove-photo").addEventListener("click", () => {
  photoInput.value = "";
  updatePhotoPreview(null);
});

document.querySelector("#location-button").addEventListener("click", () => {
  const status = document.querySelector("#location-status");
  if (!navigator.geolocation) {
    status.textContent = "Location is not available in this browser. Choose campus locations manually.";
    return;
  }

  status.textContent = "Waiting for location permission…";
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => {
      locationContext = {
        latitude: Number(coords.latitude.toFixed(5)),
        longitude: Number(coords.longitude.toFixed(5)),
      };
      status.textContent = `Shared for context: ${locationContext.latitude}, ${locationContext.longitude}. Choose campus locations manually.`;
    },
    (error) => {
      locationContext = null;
      if (error.code === error.PERMISSION_DENIED) {
        status.textContent = "Location permission was not granted. You can still choose campus locations manually.";
      } else if (error.code === error.TIMEOUT) {
        status.textContent = "Location lookup timed out. You can still choose campus locations manually.";
      } else {
        status.textContent = "Location could not be read. You can still choose campus locations manually.";
      }
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
  );
});

async function attachReferencePhoto(deliveryId) {
  const photo = photoInput.files[0];
  if (!photo) throw new Error("Choose the recipient reference photo first.");
  const formData = new FormData();
  formData.append("image", photo);
  await apiRequest(`/deliveries/${encodeURIComponent(deliveryId)}/reference-face`, {
    method: "POST",
    body: formData,
  });
}

deliveryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!deliveryForm.reportValidity()) return;

  const submitButton = document.querySelector("#create-button");
  submitButton.disabled = true;
  retryAttachButton.hidden = true;
  setMessage("Preparing the delivery and attaching its reference photo…");

  try {
    const requestBody = {
      pickup_id: pickupSelect.value,
      drop_id: dropSelect.value,
      recipient_name: document.querySelector("#recipient-name").value.trim(),
      location_context: locationContext,
    };
    const delivery = await apiRequest("/deliveries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    });
    lastCreatedDelivery = delivery;

    try {
      await attachReferencePhoto(delivery.delivery_id);
    } catch (error) {
      retryAttachButton.hidden = false;
      await refreshJobs();
      watchDelivery.value = delivery.delivery_id;
      await refreshDeliveryStatus(delivery.delivery_id);
      setMessage(`Delivery ${delivery.delivery_id} was created, but the photo did not attach: ${error.message}. Retry the attachment before the rover reaches drop-off.`, "error");
      return;
    }

    await refreshJobs();
    watchDelivery.value = delivery.delivery_id;
    await refreshDeliveryStatus(delivery.delivery_id);
    setMessage(`Delivery ${delivery.delivery_id} is prepared. Reference Photo Ready — attached before drop-off.`, "success");
    document.querySelector("#recipient-name").value = "";
    photoInput.value = "";
    updatePhotoPreview(null);
    startStatusPolling();
  } catch (error) {
    setMessage(`Could not prepare delivery: ${error.message}`, "error");
  } finally {
    submitButton.disabled = false;
  }
});

retryAttachButton.addEventListener("click", async () => {
  if (!lastCreatedDelivery) return;
  retryAttachButton.disabled = true;
  try {
    await attachReferencePhoto(lastCreatedDelivery.delivery_id);
    retryAttachButton.hidden = true;
    await refreshJobs();
    watchDelivery.value = lastCreatedDelivery.delivery_id;
    await refreshDeliveryStatus(lastCreatedDelivery.delivery_id);
    setMessage("Reference Photo Ready — attached to the delivery.", "success");
    photoInput.value = "";
    updatePhotoPreview(null);
    startStatusPolling();
  } catch (error) {
    setMessage(`Photo attachment failed: ${error.message}`, "error");
  } finally {
    retryAttachButton.disabled = false;
  }
});

function showScanState(delivery, robot) {
  const status = delivery.scan_status || "waiting";
  scanState.className = "scan-state";
  if (status === "scanning") {
    scanState.classList.add("is-scanning");
    scanStatus.textContent = "Scanning via Rover Camera";
    scanDetail.textContent = "The rover backend is checking the captured face against the attached reference photo.";
    roverStage.textContent = robot.stage || "Verifying Recipient";
  } else if (status === "matched") {
    scanState.classList.add("is-success");
    scanStatus.textContent = "Face Matched — Compartment Unlocked / Delivered";
    scanDetail.textContent = "The backend reports a match for this delivery.";
    roverStage.textContent = robot.stage || "Delivered";
  } else if (status === "mismatch") {
    scanState.classList.add("is-mismatch");
    scanStatus.textContent = "Face Mismatch — Retry Scan";
    scanDetail.textContent = "The rover can capture another scan. The reference photo stays attached to this job.";
    roverStage.textContent = robot.stage || "Verifying Recipient";
  } else {
    scanStatus.textContent = "Waiting for Rover Scan";
    scanDetail.textContent = delivery.reference_face_ready
      ? "Reference Photo Ready. Waiting for the rover camera when it reaches the drop location."
      : "Attach a reference photo before the rover reaches the drop location.";
    roverStage.textContent = robot.stage || (delivery.status === "delivered" ? "Delivered" : "Idle");
  }
  document.querySelector("#scan-updated").textContent = `Delivery ${delivery.delivery_id} · backend status`;
}

async function refreshDeliveryStatus(deliveryId) {
  if (!deliveryId) return;
  try {
    const [delivery, robot] = await Promise.all([
      apiRequest(`/deliveries/${encodeURIComponent(deliveryId)}`),
      apiRequest("/robot/status"),
    ]);
    showScanState(delivery, robot);
  } catch (error) {
    scanStatus.textContent = "Waiting for Rover Scan";
    scanDetail.textContent = `Could not refresh backend status: ${error.message}`;
  }
}

function startStatusPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => refreshDeliveryStatus(watchDelivery.value), 3500);
}

watchDelivery.addEventListener("change", () => {
  if (watchDelivery.value) {
    refreshDeliveryStatus(watchDelivery.value);
    startStatusPolling();
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
});

function renderJobs(jobs) {
  const list = document.querySelector("#jobs-list");
  watchDelivery.replaceChildren(new Option("Choose a delivery", ""));
  if (jobs.length === 0) {
    list.innerHTML = '<p class="empty-state">No delivery jobs yet. Prepare one to see it here.</p>';
    return;
  }
  list.replaceChildren();
  for (const job of [...jobs].reverse()) {
    const option = new Option(`${job.delivery_id} · ${job.recipient_name}`, job.delivery_id);
    watchDelivery.add(option);

    const row = document.createElement("div");
    row.className = "job-row";
    const icon = document.createElement("span");
    icon.className = "job-icon";
    icon.textContent = "↗";
    const copy = document.createElement("div");
    copy.className = "job-copy";
    const name = document.createElement("strong");
    name.textContent = job.recipient_name;
    const route = document.createElement("span");
    route.textContent = `${job.pickup_id} → ${job.drop_id} · ${job.delivery_id}`;
    const status = document.createElement("span");
    status.className = `job-status ${job.reference_face_ready ? "ready" : ""}`;
    status.textContent = job.reference_face_ready ? "PHOTO READY" : "PHOTO NEEDED";
    copy.append(name, route);
    row.append(icon, copy, status);
    row.addEventListener("click", () => {
      watchDelivery.value = job.delivery_id;
      refreshDeliveryStatus(job.delivery_id);
      startStatusPolling();
    });
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `Watch delivery for ${job.recipient_name}`);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        row.click();
      }
    });
    list.append(row);
  }
}

async function refreshJobs() {
  try {
    const jobs = await apiRequest("/deliveries");
    const selected = watchDelivery.value;
    renderJobs(jobs);
    if (selected && [...watchDelivery.options].some((option) => option.value === selected)) {
      watchDelivery.value = selected;
    }
  } catch (error) {
    const message = document.createElement("p");
    message.className = "empty-state";
    message.textContent = `Could not load jobs: ${error.message}`;
    document.querySelector("#jobs-list").replaceChildren(message);
  }
}

document.querySelector("#refresh-jobs").addEventListener("click", refreshJobs);

async function checkConnection() {
  try {
    await apiRequest("/health");
    document.querySelector("#connection-label").textContent = "Backend connected";
  } catch {
    document.querySelector("#connection-label").textContent = "Backend unavailable";
  }
}

loadWaypoints();
refreshJobs();
checkConnection();
