
"use strict";

const $ = (id) => document.getElementById(id);
const key = "prisma-local-v1";
const openedAsFile = window.location.protocol === "file:";
const usbAvailable = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
const labels = { stable: "Bien según el cuidador", review: "Requiere revisión", help: "Necesita ayuda" };
const emptyState = () => ({ check: null, contacts: [], latest: null, updates: [], history: [] });
const real = load();
let demo = null;
const bleServiceId = "9c6c35a0-8d34-4eb7-a710-0da5e8f20f10";
const bleStreamId = "9c6c35a1-8d34-4eb7-a710-0da5e8f20f10";
let transport = "ble";
let bleAvailable = Boolean(navigator.bluetooth);
let bleDevice = null;
let bleStream = null;
let blePending = "";
let bleDecoder = new TextDecoder();
let bleMessage = "";
let gpsConnected = false;
let gpsPort = "";
let lastSequence = -1;
let nextAttempt = 0;
let autoConnect = true;
let polling = false;
let busy = false;
let serialMessage = "";
let signal = null;
let lastSave = 0;
let editIndex = -1;
let map, marker, route;
let shownPoint, shownView;
let tilesFailed = false;
let renderedHistory;
const formatDate = new Intl.DateTimeFormat("es-CL", { dateStyle: "short", timeStyle: "medium" });

function load() {
  try {
    return { ...emptyState(), ...JSON.parse(localStorage.getItem(key)) };
  } catch {
    $("storage-warning").textContent = "No se pudieron recuperar los datos guardados.";
    $("storage-warning").hidden = false;
    return emptyState();
  }
}

function save() {
  try {
    localStorage.setItem(key, JSON.stringify(real));
    lastSave = Date.now();
  } catch {
    $("storage-warning").textContent = "El navegador no pudo guardar los datos. Los cambios siguen visibles en esta sesión.";
    $("storage-warning").hidden = false;
  }
}

function coordinate(value, hemisphere, latitude) {
  const digits = latitude ? 4 : 5;
  if (!new RegExp("^\\d{" + digits + "}(?:\\.\\d+)?$").test(value || "")) return NaN;
  if (!(latitude ? /^[NS]$/ : /^[EW]$/).test(hemisphere || "")) return NaN;
  const degrees = Number(value.slice(0, digits - 2));
  const minutes = Number(value.slice(digits - 2));
  const absolute = degrees + minutes / 60;
  if (minutes >= 60 || absolute > (latitude ? 90 : 180)) return NaN;
  return "SW".includes(hemisphere) ? -absolute : absolute;
}

function parseGps(line) {
  const legacy = line.match(/^imu=.*\bnmea=(\d+)\s+fix=([01])\s+sats=(\d+)(?:\s|$)/);
  if (legacy) return { kind: "legacy", receiving: Number(legacy[1]) > 0, fix: legacy[2] === "1", sats: Number(legacy[3]) };

  const sentence = line.match(/^\$([A-Z]{2}(?:RMC|GGA),[^*]+)\*([\dA-F]{2})$/i);
  if (!sentence) return null;
  const checksum = [...sentence[1]].reduce((sum, character) => sum ^ character.charCodeAt(0), 0);
  if (checksum !== parseInt(sentence[2], 16)) return null;
  const fields = sentence[1].split(",");
  const gga = fields[0].endsWith("GGA");
  const sats = gga && /^\d{1,2}$/.test(fields[7] || "") ? Number(fields[7]) : null;
  // GGA qualities 1–5 represent measured positioning. Exclude estimated/manual/simulated fixes.
  const valid = gga ? /^[1-5]$/.test(fields[6] || "") : fields[2] === "A" && !/^[EMNS]$/.test(fields[12] || "");
  const offset = gga ? 2 : 3;
  const lat = coordinate(fields[offset], fields[offset + 1], true);
  const lon = coordinate(fields[offset + 2], fields[offset + 3], false);
  return { kind: "nmea", sats, fix: valid && Number.isFinite(lat) && Number.isFinite(lon), lat, lon };
}

function distance(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function recordGps(data, time = Date.now()) {
  const previousTime = signal?.last;
  const sameSource = signal?.kind === data.kind;
  signal = { ...data, last: time, sats: data.sats ?? (sameSource && time - previousTime < 15000 ? signal.sats : null) };
  if (data.kind !== "nmea" || !data.fix) return;
  const point = { lat: data.lat, lon: data.lon, time };
  const lastUpdate = real.updates[0];
  const lastPoint = real.history.at(-1);
  real.latest = point;
  let changed = false;
  if (!lastUpdate || time - lastUpdate.time >= 5000) {
    real.updates = [point, ...real.updates].slice(0, 5);
    changed = true;
  }
  if (!lastPoint || time - lastPoint.time >= 120000 ||
      (time - lastPoint.time >= 10000 && distance(lastPoint, point) >= 20)) {
    real.history = [...real.history, point].slice(-3000);
    changed = true;
  }
  if (changed || time - lastSave >= 5000) save();
}

function formatCoord(point) {
  return point.lat.toFixed(5) + "°, " + point.lon.toFixed(5) + "°";
}

function loadLanMapScript(url, integrity) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.integrity = integrity;
    script.crossOrigin = "anonymous";
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
}

async function initLanMap() {
  const style = document.createElement("link");
  style.rel = "stylesheet";
  style.href = "https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.css";
  style.integrity = "sha384-MinO0mNliZ3vwppuPOUnGa+iq619pfMhLVUXfC4LHwSCvF9H+6P/KO4Q7qBOYV5V";
  style.crossOrigin = "anonymous";
  document.head.append(style);
  try {
    await loadLanMapScript("https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.js",
      "sha384-SYKAG6cglRMN0RVvhNeBY0r3FYKNOJtznwA0v7B5Vp9tr31xAHsZC0DqkQ/pZDmj");
    await loadLanMapScript("https://cdn.jsdelivr.net/npm/@maplibre/maplibre-gl-leaflet@0.0.22/leaflet-maplibre-gl.js",
      "sha384-4CB9Vtol9LN6lGgBCvmPLbUEZwilrqIvPieSRurgAXAB7FVJaLS9n8WyAIA5wjQ+");
    const layer = L.maplibreGL({ style: "https://tiles.openfreemap.org/styles/liberty" }).addTo(map);
    const basemap = layer.getMaplibreMap();
    basemap.on("error", () => {
      tilesFailed = true;
      updateMapMessage();
    });
    basemap.on("load", () => {
      tilesFailed = false;
      updateMapMessage();
    });
  } catch {
    tilesFailed = true;
    updateMapMessage();
  }
}


function initMap() {
  if (openedAsFile || !window.L) return;
  map = L.map("map", { scrollWheelZoom: false }).setView([-33.44, -70.65], 12);
  marker = L.circleMarker([0, 0], { radius: 9, color: "#fff", weight: 3, fillColor: "#12634e", fillOpacity: 1 });
  route = L.polyline([], { color: "#12634e", weight: 4, opacity: .85 }).addTo(map);
  if (!usbAvailable) {
    void initLanMap();
    return;
  }
  L.tileLayer("https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png", {
    maxZoom: 19, noWrap: true,
    attribution: '&copy; <a href="https://stadiamaps.com/attribution/">Stadia Maps</a>, &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a>, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  }).on("tileerror", () => {
    tilesFailed = true;
    updateMapMessage();
  }).on("tileload", () => {
    tilesFailed = false;
    updateMapMessage();
  }).addTo(map);
}

function updateMapMessage() {
  const message = $("map-message");
  if (openedAsFile) message.textContent = "Abre Prisma en localhost para cargar el mapa.";
  else if (!map) message.textContent = "Mapa no disponible. Revisa la conexión a internet.";
  else if (tilesFailed) message.textContent = "El mapa base no está disponible.";
  else message.textContent = "Esperando la primera posición GPS.";
  message.hidden = Boolean(map && !tilesFailed && (demo || real).latest);
}

function center(point) {
  if (!map || !point) return;
  map.setView([point.lat, point.lon], Math.max(16, map.getZoom()));
}

function pointRow(point, interactive) {
  const item = document.createElement("li");
  item.className = "item";
  const text = document.createElement("div");
  const time = document.createElement("strong");
  time.textContent = formatDate.format(point.time);
  const coords = document.createElement("small");
  coords.textContent = formatCoord(point);
  text.append(time, coords);
  item.append(text);
  if (interactive && map) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "point-btn";
    button.textContent = "Ver punto";
    button.addEventListener("click", () => {
      center(point);
      $("ubicacion").scrollIntoView();
    });
    item.append(button);
  }
  return item;
}

function renderHistory(state) {
  const period = $("period").value;
  const cutoff = period === "all" ? 0 : Date.now() - Number(period) * 86400000;
  const points = state.history.filter((point) => point.time >= cutoff);
  const signature = [state.history, points.length, period];
  if (renderedHistory?.every((value, index) => value === signature[index])) return;
  renderedHistory = signature;
  const segments = [];
  points.forEach((point, index) => {
    if (index === 0 || point.time - points[index - 1].time > 150000) segments.push([]);
    segments.at(-1).push([point.lat, point.lon]);
  });
  if (map) route.setLatLngs(segments);
  $("history").replaceChildren(...points.slice().reverse().map((point) => pointRow(point, true)));
  $("history-empty").hidden = points.length > 0;
  $("history-count").textContent = points.length ? points.length + (points.length === 1 ? " punto registrado" : " puntos registrados") : "";
}

function renderContacts() {
  const state = demo || real;
  $("contacts").replaceChildren(...state.contacts.map((contact, index) => {
    const item = document.createElement("li");
    item.className = "item";
    const details = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = contact.name;
    const role = document.createElement("small");
    role.textContent = contact.role;
    const phone = document.createElement(demo ? "small" : "a");
    if (!demo) phone.href = "tel:" + contact.phone.replace(/[^\d+]/g, "");
    phone.textContent = contact.phone;
    details.append(name, role, phone);
    item.append(details);
    if (!demo) {
      const controls = document.createElement("div");
      controls.className = "item-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = "Editar";
      edit.setAttribute("aria-label", "Editar a " + contact.name);
      edit.addEventListener("click", () => openContact(index));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Quitar";
      remove.setAttribute("aria-label", "Quitar a " + contact.name);
      remove.addEventListener("click", () => {
        if (!confirm("¿Quitar a " + contact.name + " de la red de apoyo?")) return;
        real.contacts.splice(index, 1);
        save();
        renderContacts();
      });
      controls.append(edit, remove);
      item.append(controls);
    }
    return item;
  }));
  $("contacts-empty").hidden = state.contacts.length > 0;
}

let renderedUpdates;
function render() {
  const state = demo || real;
  const latest = state.latest;
  const check = state.check;
  $("check-status").textContent = labels[check?.level] || "Sin registro";
  $("check-status").dataset.level = check?.level || "";
  $("check-meta").textContent = check ? "Registro manual · " + formatDate.format(check.time) : "Última observación ingresada por un cuidador.";
  $("check-note").textContent = check?.note || "";
  $("check-note").hidden = !check?.note;
  $("last-time").textContent = latest ? formatDate.format(latest.time) : "Sin datos";
  $("last-coords").textContent = latest ? formatCoord(latest) : "A la espera de coordenadas válidas";
  const bluetooth = transport === "ble";
  const connected = bluetooth ? Boolean(bleStream && bleDevice?.gatt?.connected) : gpsConnected;
  const link = bluetooth ? "Bluetooth conectado" : "USB conectado";
  const active = signal && Date.now() - signal.last <= 15000;
  let status = "Desconectado";
  let detail = bluetooth
    ? bleMessage || "Selecciona Prisma GPS para recibir la ubicación por Bluetooth."
    : serialMessage || "Prisma busca el LILYGO conectado por USB.";
  if (bluetooth && !bleAvailable) {
    detail = navigator.bluetooth
      ? (usbAvailable ? "No se detecta Bluetooth activo. Actívalo en Windows o usa USB." : "Activa Bluetooth en Android y concede a Chrome el permiso de dispositivos cercanos.")
      : "Abre la dirección HTTPS de Prisma en Chrome con el certificado local instalado.";
  }
  if (demo) {
    status = "GPS simulado";
    detail = "Datos de demostración";
  } else if (connected) {
    status = link;
    detail = bluetooth ? "Esperando mensajes GPS del LILYGO." : "Esperando datos del GPS en " + gpsPort + ".";
    if (active) {
      status = signal.fix ? "Posición válida" : "Buscando satélites";
      detail = signal.fix
        ? (signal.sats === null ? link : link + " · " + signal.sats + " satélites en uso")
        : link + ". Esperando una posición con vista despejada del cielo.";
    } else if (signal) {
      status = "Sin señal reciente";
      detail = "La tarjeta dejó de enviar datos GPS.";
    }
  }
  if (!openedAsFile) {
    $("connect").textContent = bluetooth && connected ? "Desconectar Bluetooth" : "Conectar Bluetooth";
    $("connect").disabled = busy;
    $("connect-usb").textContent = !bluetooth && connected ? "Desconectar USB" : "Usar USB";
    $("connect-usb").hidden = !usbAvailable;
    $("connect-usb").disabled = busy;
  }
  $("gps-status").textContent = status;
  if ($("gps-meta").textContent !== detail) $("gps-meta").textContent = detail;
  $("center-map").disabled = !latest || !map;
  if (map && (latest !== shownPoint || shownView !== state)) {
    if (latest) {
      marker.setLatLng([latest.lat, latest.lon]).addTo(map);
      if (!shownPoint || shownView !== state) center(latest);
    } else {
      marker.remove();
      map.setView([-33.44, -70.65], 12);
    }
  }
  shownPoint = latest;
  shownView = state;
  updateMapMessage();
  if (renderedUpdates !== state.updates) {
    $("updates").replaceChildren(...state.updates.map((point) => pointRow(point, false)));
    renderedUpdates = state.updates;
  }
  $("updates-empty").hidden = state.updates.length > 0;
  renderHistory(state);
}

function setAutoConnect(enabled) {
  autoConnect = enabled;
  try { localStorage.setItem("prisma-gps-auto", String(enabled)); } catch {}
}

async function syncGps(action = "") {
  if (openedAsFile || polling || transport !== "usb") return;
  polling = true;
  try {
    const reply = await fetch("/gps" + (action ? "/" + action : ""), {
      method: action ? "POST" : "GET",
      headers: { "X-Prisma-Local": "1" },
      signal: AbortSignal.timeout(8000)
    });
    if (!reply.ok) throw Error("Servicio GPS no disponible");
    const data = await reply.json();
    if (transport !== "usb") return;
    gpsConnected = data.connected;
    gpsPort = data.port;
    serialMessage = data.error || (autoConnect ? "Buscando el LILYGO por USB." : "Pulsa Conectar GPS para reanudar.");
    if (!gpsConnected) signal = null;
    if (gpsConnected && data.sequence !== lastSequence && data.chunk) {
      lastSequence = data.sequence;
      for (const line of data.chunk.split("\n")) {
        const reading = parseGps(line.trim());
        if (reading) recordGps(reading);
      }
    }
  } catch {
    gpsConnected = false;
    signal = null;
    serialMessage = "No se pudo acceder al GPS local. Abre Prisma con Iniciar-Prisma.cmd.";
  } finally {
    polling = false;
    if (action) nextAttempt = Date.now() + 5000;
    render();
  }
}

async function connectUsb() {
  if (busy || polling) return;
  const enable = transport !== "usb" || !gpsConnected;
  if (transport === "ble" && bleDevice?.gatt?.connected) {
    bleDevice.removeEventListener("gattserverdisconnected", onBluetoothDisconnected);
    bleDevice.gatt.disconnect();
    clearBluetooth("");
  }
  chooseTransport("usb");
  busy = true;
  setAutoConnect(enable);
  if (enable && demo) toggleDemo();
  render();
  try {
    await syncGps(enable ? "connect" : "disconnect");
  } finally {
    busy = false;
    render();
  }
}

function chooseTransport(value) {
  transport = value;
  signal = null;
  try { localStorage.setItem("prisma-gps-transport", value); } catch {}
}

function readBluetooth(event) {
  const input = blePending + bleDecoder.decode(event.target.value, { stream: true });
  // A new sentence also resynchronizes after a missing notification.
  const lines = input.split("\n");
  blePending = lines.pop();
  if (blePending.length > 200) blePending = blePending.slice(blePending.lastIndexOf("$"));
  if (blePending.length > 200) blePending = "";
  for (const line of lines) {
    const start = line.lastIndexOf("$");
    const reading = start < 0 ? null : parseGps(line.slice(start).trim());
    if (reading) recordGps(reading);
  }
  render();
}

function clearBluetooth(message) {
  if (bleStream) bleStream.removeEventListener("characteristicvaluechanged", readBluetooth);
  bleStream = null;
  blePending = "";
  bleDecoder = new TextDecoder();
  bleMessage = message;
  signal = null;
}

function onBluetoothDisconnected() {
  clearBluetooth("Se perdió la conexión Bluetooth. Acerca el LILYGO y vuelve a conectar.");
  render();
}

async function openBluetooth(device) {
  if (bleDevice) bleDevice.removeEventListener("gattserverdisconnected", onBluetoothDisconnected);
  bleDevice = device;
  device.addEventListener("gattserverdisconnected", onBluetoothDisconnected);
  const connection = await device.gatt.connect();
  const service = await connection.getPrimaryService(bleServiceId);
  const stream = await service.getCharacteristic(bleStreamId);
  bleStream = stream;
  stream.addEventListener("characteristicvaluechanged", readBluetooth);
  await stream.startNotifications();
  if (!device.gatt.connected) throw Error("Bluetooth desconectado");
  try { localStorage.setItem("prisma-ble-device", device.id); } catch {}
}

async function connectBluetooth() {
  if (openedAsFile) {
    window.location.assign("http://localhost:8765/");
    return;
  }
  if (busy) return;
  if (transport === "ble" && bleDevice?.gatt?.connected) {
    bleDevice.removeEventListener("gattserverdisconnected", onBluetoothDisconnected);
    bleDevice.gatt.disconnect();
    clearBluetooth("Bluetooth desconectado.");
    try { localStorage.removeItem("prisma-ble-device"); } catch {}
    render();
    return;
  }
  chooseTransport("ble");
  if (!navigator.bluetooth) {
    render();
    return;
  }
  busy = true;
  render();
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [bleServiceId] }, { name: "Prisma GPS" }],
      optionalServices: [bleServiceId]
    });
    if (demo) toggleDemo();
    await openBluetooth(device);
  } catch (error) {
    bleDevice?.gatt?.disconnect();
    clearBluetooth(error.name === "NotFoundError"
      ? "Selecciona Prisma GPS en la lista de Chrome."
      : "No se pudo abrir Bluetooth. Acerca la tarjeta y acepta el emparejamiento si Windows lo solicita.");
  } finally {
    busy = false;
    render();
  }
}

async function checkBluetooth() {
  if (!navigator.bluetooth) return;
  try {
    bleAvailable = await navigator.bluetooth.getAvailability();
    if (!bleAvailable || transport !== "ble" || busy || !navigator.bluetooth.getDevices) return;
    const id = localStorage.getItem("prisma-ble-device");
    if (!id) return;
    const devices = await navigator.bluetooth.getDevices();
    const device = devices.find((item) => item.id === id);
    if (!device || busy || transport !== "ble") return;
    busy = true;
    render();
    try { await openBluetooth(device); }
    catch {
      bleDevice?.gatt?.disconnect();
      clearBluetooth("Pulsa Conectar Bluetooth para recuperar el enlace.");
    } finally { busy = false; }
  } catch {
    bleAvailable = false;
  } finally { render(); }
}


function toggleDemo() {
  if (demo) {
    demo = null;
  } else {
    const now = Date.now();
    const path = [[-33.4392, -70.6420], [-33.4388, -70.6405], [-33.4380, -70.6392], [-33.4371, -70.6384], [-33.4365, -70.6377]];
    const points = path.map(([lat, lon], index) => ({ lat, lon, time: now - (path.length - 1 - index) * 120000 }));
    demo = {
      check: { level: "stable", note: "Paseo acompañado por la tarde.", time: now - 780000 },
      latest: points.at(-1), updates: points.slice().reverse(), history: points,
      contacts: [
        { name: "Camila Rojas", role: "Familiar", phone: "+56 9 0000 0000" },
        { name: "Diego Morales", role: "Cuidador", phone: "+56 9 0000 0001" }
      ]
    };
  }
  $("demo-banner").hidden = !demo;
  $("demo").textContent = demo ? "Salir de la demostración" : "Ver demostración";
  $("edit-check").disabled = Boolean(demo);
  $("add-contact").disabled = Boolean(demo);
  renderContacts();
  render();
}

function openContact(index = -1) {
  editIndex = index;
  const contact = real.contacts[index];
  $("contact-title").textContent = contact ? "Editar contacto autorizado" : "Añadir contacto autorizado";
  $("name-input").value = contact?.name || "";
  $("role-input").value = contact?.role || "";
  $("phone-input").value = contact?.phone || "";
  $("phone-input").setCustomValidity("");
  $("name-input").setCustomValidity("");
  $("contact-dialog").showModal();
}

$("connect").addEventListener("click", connectBluetooth);
$("connect-usb").addEventListener("click", connectUsb);
$("demo").addEventListener("click", toggleDemo);
$("period").addEventListener("change", render);
$("center-map").addEventListener("click", () => center((demo || real).latest));
$("add-contact").addEventListener("click", () => openContact());
$("edit-check").addEventListener("click", () => {
  $("check-input").value = real.check?.level || "stable";
  $("note-input").value = real.check?.note || "";
  $("check-dialog").showModal();
});
document.querySelectorAll("[data-close]").forEach((button) => {
  button.addEventListener("click", () => $(button.dataset.close).close());
});
$("check-form").addEventListener("submit", (event) => {
  event.preventDefault();
  real.check = { level: $("check-input").value, note: $("note-input").value.trim(), time: Date.now() };
  save();
  $("check-dialog").close();
  render();
});
for (const id of ["name-input", "phone-input"]) {
  $(id).addEventListener("input", (event) => event.target.setCustomValidity(""));
}
$("contact-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("name-input").value.trim();
  const phone = $("phone-input").value.trim();
  $("name-input").setCustomValidity(name ? "" : "Ingresa el nombre del contacto.");
  $("phone-input").setCustomValidity(/^\+?[\d ()-]+$/.test(phone) && phone.replace(/\D/g, "").length >= 7 ? "" : "Ingresa un teléfono válido.");
  if (!event.target.reportValidity()) return;
  const contact = { name, role: $("role-input").value.trim(), phone };
  if (editIndex === -1) real.contacts.push(contact);
  else real.contacts[editIndex] = contact;
  save();
  $("contact-dialog").close();
  renderContacts();
});
window.addEventListener("pagehide", () => { if (real.latest) save(); });
if (openedAsFile) {
  $("file-notice").hidden = false;
  $("connect").textContent = "Abrir en localhost";
  window.location.replace("http://localhost:8765/");
}
if (!openedAsFile) {
  try {
    transport = usbAvailable && localStorage.getItem("prisma-gps-transport") === "usb" ? "usb" : "ble";
    autoConnect = localStorage.getItem("prisma-gps-auto") !== "false";
  } catch {}
  if (navigator.bluetooth) {
    navigator.bluetooth.addEventListener("availabilitychanged", (event) => {
      bleAvailable = event.value;
      render();
    });
    void checkBluetooth();
  }
}
initMap();
renderContacts();
render();
if (!openedAsFile) {
  const poll = () => {
    if (transport === "ble") {
      render();
      return;
    }
    if (busy || polling) return;
    const action = autoConnect && !gpsConnected && Date.now() >= nextAttempt ? "connect" : "";
    void syncGps(action);
  };
  poll();
  setInterval(poll, 1000);
}