const get = id => document.getElementById(id);
const wholeNumber = new Intl.NumberFormat("de-DE", {maximumFractionDigits: 0});
const percent = new Intl.NumberFormat("de-DE", {style: "percent", maximumFractionDigits: 1});
const decimal = new Intl.NumberFormat("de-DE", {maximumFractionDigits: 2});
const repeaterNames = new Intl.Collator("de-DE", {numeric: true, sensitivity: "base"});
const frequency = new Intl.NumberFormat("de-DE", {maximumFractionDigits: 3});
const dateTime = new Intl.DateTimeFormat("de-DE", {dateStyle: "short", timeStyle: "medium"});
const clock = new Intl.DateTimeFormat("de-DE", {hour: "2-digit", minute: "2-digit"});
const relativeTime = new Intl.RelativeTimeFormat("de-DE", {style: "short"});
const eventClock = new Intl.DateTimeFormat("de-DE", {timeStyle: "medium"});
const activityWindow = document.querySelectorAll("[data-window]");
const repeaterSortButtons = document.querySelectorAll("[data-repeater-sort]");
const rssiBars = {strong: 5, fair: 3, weak: 2};
const chart = get("packet-chart");
const chartContext = chart.getContext("2d");

let live;
let history;
let selectedWindow = "15m";
let selectedPoint = null;
let chartLayout = null;
let repeaterSort = {column: "rssi", direction: "descending"};
let repeaterMap;
let mapTrigger;

function label(value, format = wholeNumber, unit = "") {
  return Number.isFinite(value) ? format.format(value) + unit : "—";
}

function set(id, text) {
  get(id).textContent = text;
}

function status() {
  const age = live ? Date.now() / 1000 - live.sampledAt : Infinity;
  const state = !live ? "waiting" : age > 35 ? "stale" : live.radio.status;
  const messages = {
    online: "Funkmodem verbunden",
    offline: "Funkmodem nicht verfügbar",
    unknown: "Funkstatus unbekannt",
    stale: "Daten veraltet",
    waiting: "Warte auf Messdaten",
  };
  if (get("status").dataset.state !== state) {
    get("status").dataset.state = state;
    set("status", messages[state]);
  }
  if (live) {
    set("updated", "Letzter Abruf " + dateTime.format(live.sampledAt * 1000));
  }
}

function uptimeText(seconds) {
  if (!Number.isFinite(seconds)) return "—";
  const minutes = Math.floor(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days) return days + " T. " + hours + " Std.";
  if (hours) return hours + " Std. " + minutes % 60 + " Min.";
  return minutes + " Min.";
}

function updateRadio(radio, received) {
  const profile = [
    Number.isFinite(radio.frequencyHz) ? frequency.format(radio.frequencyHz / 1e6) + " MHz" : null,
    Number.isFinite(radio.bandwidthHz) ? frequency.format(radio.bandwidthHz / 1000) + " kHz" : null,
    Number.isFinite(radio.spreadingFactor) ? "SF" + radio.spreadingFactor : null,
  ].filter(Boolean);
  get("radio-profile").hidden = !profile.length;
  set("radio-profile", profile.join(" · "));
  const budget = get("budget-meter");
  const haveBudget = Number.isFinite(radio.txAirtimeMs) && radio.txBudgetMs > 0;
  budget.hidden = !haveBudget;
  if (haveBudget) {
    const actual = decimal.format(radio.txAirtimeMs / 1000) + " von max. " + decimal.format(radio.txBudgetMs / 1000) + " s";
    set("budget", actual);
    budget.value = radio.txAirtimeMs / radio.txBudgetMs;
    budget.high = 0.85;
    budget.optimum = 0;
    budget.setAttribute("aria-valuetext", actual);
  } else {
    set("budget", "—");
  }
  set("noise", label(radio.noiseFloor, decimal, " dBm"));
  const errors = radio.crcErrors;
  const hasErrors = Number.isFinite(errors) && errors >= 0;
  const total = received + errors;
  const rate = hasErrors && Number.isFinite(received) && received >= 0 && total > 0
    ? percent.format(errors / total)
    : "—";
  set("crc", hasErrors ? rate + " · " + label(errors, wholeNumber, " Fehler") : rate);
  set("uptime", uptimeText(radio.uptime));
}

function sortedRepeaters(repeaters) {
  const {column, direction} = repeaterSort;
  const order = direction === "ascending" ? 1 : -1;
  return [...repeaters].sort((a, b) => {
    const byName = repeaterNames.compare(a.name, b.name);
    if (column === "name") return order * byName;

    const first = a[column];
    const second = b[column];
    const hasFirst = Number.isFinite(first);
    const hasSecond = Number.isFinite(second);
    if (hasFirst !== hasSecond) return hasFirst ? -1 : 1;
    return (hasFirst ? order * (first - second) : 0) || byName;
  });
}

function showRssi(cell, rssi) {
  if (!Number.isFinite(rssi)) {
    cell.textContent = "—";
    return;
  }
  const level = rssi > -105 ? "strong" : rssi < -113 ? "weak" : "fair";
  const reading = document.createElement("span");
  reading.className = "rssi-reading";
  reading.dataset.level = level;
  const bars = document.createElement("span");
  bars.className = "rssi-bars";
  bars.setAttribute("aria-hidden", "true");
  for (let index = 0; index < 5; index += 1) {
    const bar = document.createElement("i");
    if (index < rssiBars[level]) bar.className = "is-filled";
    bars.append(bar);
  }
  reading.append(bars, label(rssi, decimal, " dBm"));
  cell.append(reading);
}

function directAge(timestamp) {
  const age = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
  if (age < 10) return "gerade eben";
  const [seconds, unit] = [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]]
    .find(([size]) => age >= size);
  return relativeTime.format(-Math.floor(age / seconds), unit);
}

function showDirectAge(cell, timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    cell.textContent = "—";
    return;
  }
  const time = document.createElement("time");
  const stamp = new Date(timestamp * 1000);
  time.dateTime = stamp.toISOString();
  time.title = dateTime.format(stamp);
  time.dataset.directReceivedAt = timestamp;
  time.textContent = directAge(timestamp);
  cell.append(time);
}

function showRepeaters(repeaters) {
  const body = get("repeater-rows");
  body.replaceChildren();
  get("repeater-count").hidden = false;
  set("repeater-count", wholeNumber.format(repeaters.length));
  if (!repeaters.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = 5;
    cell.className = "empty-row";
    cell.textContent = "Noch keine direkten Repeater erfasst.";
  }
  for (const repeater of sortedRepeaters(repeaters)) {
    const row = body.insertRow();
    row.insertCell().textContent = repeater.name;
    showDirectAge(row.insertCell(), repeater.lastDirectAt);
    showRssi(row.insertCell(), repeater.rssi);
    row.insertCell().textContent = label(repeater.snr, decimal, " dB");
    row.insertCell().textContent = label(repeater.distanceKm, decimal, " km");
  }
}

function showAnnouncements(adverts) {
  const list = get("announcement-list");
  list.replaceChildren();
  if (!adverts.length) {
    const item = document.createElement("li");
    item.className = "empty-row";
    item.textContent = "Noch keine Advertisements erfasst.";
    list.append(item);
  }

  const today = new Date().toDateString();
  for (const advert of adverts) {
    const item = document.createElement("li");
    item.className = "announcement-row";
    const received = new Date(advert.time * 1000);
    const time = document.createElement("time");
    time.dateTime = received.toISOString();
    time.textContent = (received.toDateString() === today ? eventClock : dateTime).format(received);
    if (Number.isFinite(advert.firstTime) && advert.firstTime < advert.time) {
      time.title = "Erster Empfang " + dateTime.format(advert.firstTime * 1000);
    }
    const details = document.createElement("div");
    const name = document.createElement("div");
    name.className = "announcement-name";
    if (Array.isArray(advert.location)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "announcement-link";
      button.textContent = advert.name;
      button.title = "Auf der Karte zeigen";
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-controls", "repeater-map-dialog");
      button.addEventListener("click", () => openRepeaterMap(button, advert));
      name.append(button);
    } else {
      name.textContent = advert.name;
    }
    const type = document.createElement("div");
    type.className = "announcement-type";
    const route = Number.isInteger(advert.hops) && advert.hops >= 0
      ? (advert.hops === 0 ? "Direkt empfangen" : "Über " + label(advert.hops) + " Repeater")
      : "";
    type.textContent = [advert.nodeType, route].filter(Boolean).join(" · ");
    details.append(name, type);
    item.append(time, details);
    list.append(item);
  }
}

function showNodes(counters) {
  set("nodes", label(counters.nodesLastHour));
  const types = [
    ["Repeater"], ["Chat-Knoten"], ["Raumserver"],
    ["Sensor", "Sensor", "Sensoren"], ["Knoten", "weiterer Knoten", "weitere Knoten"],
  ];
  const details = [];
  for (const [type, singular = type, plural = type] of types) {
    const count = counters.nodeTypesLastHour?.[type];
    if (Number.isInteger(count) && count > 0) {
      details.push(label(count) + " " + (count === 1 ? singular : plural));
    }
  }
  get("nodes-by-type").hidden = !details.length;
  set("nodes-by-type", details.join(" · "));
}

function showLive(snapshot) {
  live = snapshot;
  set("station", live.station);
  document.title = live.station + " · MeshCore Monitor";
  set("rx", label(live.counters.rx));
  set("forwarded", label(live.counters.forwarded));
  set("duplicates", label(live.counters.floodDuplicates));
  showNodes(live.counters);
  updateRadio(live.radio, live.counters.rx);
  showRepeaters(live.repeaters);
  repeaterMap?.update(live);
  showAnnouncements(live.adverts ?? []);
  status();
}

function gridStep(value) {
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, value)));
  return [1, 2, 5, 10].map(factor => factor * magnitude).find(step => step >= value);
}

function drawSeries(ctx, points, column, x, y, color, dashed) {
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.setLineDash(dashed ? [5, 4] : []);
  ctx.beginPath();
  let open = false;
  points.forEach((point, index) => {
    if (point[column] === null) {
      open = false;
    } else {
      (open ? ctx.lineTo : ctx.moveTo).call(ctx, x(index), y(point[column]));
      open = true;
    }
  });
  ctx.stroke();
  ctx.setLineDash([]);
  points.forEach((point, index) => {
    if (point[column] === null) return;
    if (points[index - 1]?.[column] != null && points[index + 1]?.[column] != null && index !== selectedPoint) return;
    ctx.beginPath();
    ctx.arc(x(index), y(point[column]), index === selectedPoint ? 4 : 2.5, 0, 2 * Math.PI);
    ctx.fill();
  });
}

function updateChartTotals() {
  const points = history?.[selectedWindow]?.points ?? [];
  const complete = points.filter(([, received, forwarded]) =>
    Number.isFinite(received) && Number.isFinite(forwarded));
  get("chart-totals").hidden = !complete.length;
  if (!complete.length) return;

  const sums = complete.reduce(([rx, tx], [, received, forwarded]) =>
    [rx + received, tx + forwarded], [0, 0]);
  set("chart-rx-total", label(sums[0]));
  set("chart-tx-total", label(sums[1]));
  get("chart-coverage").hidden = complete.length === points.length;
  set("chart-coverage", "Summe aus " + label(complete.length) + " von " + label(points.length) + " Intervallen");
}

function drawChart() {
  const series = history?.[selectedWindow];
  const bucketSeconds = series?.bucketSeconds ?? {"15m": 10, "1h": 60, "24h": 300}[selectedWindow];
  const unit = {10: "10 Sekunden", 60: "Minute", 300: "5 Minuten"}[bucketSeconds];
  const points = series?.points ?? [];
  const counts = points.flatMap(point => point.slice(1).filter(Number.isFinite));
  chart.hidden = !counts.length;
  chart.tabIndex = counts.length ? 0 : -1;
  get("chart-empty").hidden = !!counts.length;
  if (!counts.length) {
    set("chart-empty", selectedWindow === "15m"
      ? "Der Verlauf beginnt mit zwei aufeinanderfolgenden Messpunkten."
      : "Für diesen Zeitraum liegen noch keine vollständigen Messintervalle vor.");
    set("chart-detail", "Pakete je " + unit);
    chartLayout = null;
    return;
  }
  const {width, height} = chart.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  chart.width = Math.round(width * ratio);
  chart.height = Math.round(height * ratio);
  const ctx = chartContext;
  ctx.scale(ratio, ratio);
  ctx.font = "12px system-ui, sans-serif";
  const step = gridStep(Math.max(...counts) / 4);
  const ceiling = Math.max(step * 2, Math.ceil(Math.max(...counts) / step) * step);
  const left = Math.max(34, Math.ceil(ctx.measureText(wholeNumber.format(ceiling)).width) + 10);
  const right = width - 8;
  const top = 11;
  const bottom = height - 27;
  const x = index => left + index / (points.length - 1) * (right - left);
  const y = value => bottom - value / ceiling * (bottom - top);
  chartLayout = {left, right, length: points.length};
  const palette = getComputedStyle(document.documentElement);
  const axisColor = palette.getPropertyValue("--subtle").trim();
  ctx.fillStyle = axisColor;
  ctx.strokeStyle = palette.getPropertyValue("--line").trim();
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 1;
  for (let tick = 0; tick <= ceiling; tick += step) {
    ctx.fillText(wholeNumber.format(tick), left - 7, y(tick));
    ctx.beginPath();
    ctx.moveTo(left, y(tick));
    ctx.lineTo(right, y(tick));
    ctx.stroke();
  }
  const tickCount = width < 430 ? 3 : 5;
  ctx.textBaseline = "top";
  for (let tick = 0; tick < tickCount; tick += 1) {
    const index = Math.round(tick / (tickCount - 1) * (points.length - 1));
    ctx.textAlign = tick === 0 ? "left" : tick === tickCount - 1 ? "right" : "center";
    ctx.fillText(clock.format(points[index][0] * 1000), x(index), bottom + 7);
  }
  const index = selectedPoint ?? points.findLastIndex(point => point[1] !== null || point[2] !== null);
  const [stamp, received, forwarded] = points[index];
  if (selectedPoint !== null) {
    ctx.strokeStyle = axisColor;
    ctx.beginPath();
    ctx.moveTo(x(selectedPoint), top);
    ctx.lineTo(x(selectedPoint), bottom);
    ctx.stroke();
  }
  drawSeries(ctx, points, 1, x, y, palette.getPropertyValue("--accent").trim(), false);
  drawSeries(ctx, points, 2, x, y, palette.getPropertyValue("--indigo").trim(), true);
  set("chart-detail", clock.format(stamp * 1000) + " Uhr · je " + unit +
    " · Empfang " + label(received) + " · Weiterleitung " + label(forwarded));
}

async function fetchJSON(path) {
  const response = await fetch(path, {cache: "no-store"});
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function refresh() {
  const [snapshot, timeline] = await Promise.allSettled([
    fetchJSON("data/live.json"), fetchJSON("data/history.json"),
  ]);
  if (snapshot.status === "fulfilled" && snapshot.value.sampledAt !== live?.sampledAt) {
    showLive(snapshot.value);
  } else {
    status();
    for (const time of document.querySelectorAll("#repeater-rows time[data-direct-received-at]")) {
      time.textContent = directAge(Number(time.dataset.directReceivedAt));
    }
  }
  if (timeline.status === "fulfilled") {
    history = timeline.value;
    updateChartTotals();
    drawChart();
  }
  window.setTimeout(refresh, 10000);
}

async function openRepeaterMap(trigger, selection = null) {
  const dialog = get("repeater-map-dialog");
  mapTrigger = trigger;
  set("repeater-map-title", selection ? "Karte · " + selection.name : "Direkt gehörte Repeater");
  dialog.showModal();
  try {
    if (!repeaterMap) {
      get("repeater-map-status").hidden = false;
      set("repeater-map-status", "Karte wird geladen …");
      const {createRepeaterMap} = await import("./repeater-map.js?v=3");
      repeaterMap ??= createRepeaterMap(dialog);
    }
    if (mapTrigger === trigger) repeaterMap.update(live, {fit: true, selection});
  } catch (error) {
    get("repeater-map-status").hidden = false;
    set("repeater-map-status", "Die Karte konnte nicht geladen werden.");
    console.error(error);
  }
}

get("repeater-map-open").addEventListener("click", event => openRepeaterMap(event.currentTarget));
get("repeater-map-dialog").addEventListener("close", () => {
  if (mapTrigger && !mapTrigger.isConnected) get("repeater-map-open").focus();
  mapTrigger = null;
});

for (const button of repeaterSortButtons) {
  button.addEventListener("click", () => {
    const column = button.dataset.repeaterSort;
    const direction = column === repeaterSort.column
      ? (repeaterSort.direction === "ascending" ? "descending" : "ascending")
      : (["rssi", "snr", "lastDirectAt"].includes(column) ? "descending" : "ascending");
    repeaterSort = {column, direction};
    for (const item of repeaterSortButtons) {
      const header = item.closest("th");
      if (item === button) header.setAttribute("aria-sort", direction);
      else header.removeAttribute("aria-sort");
    }
    if (live) showRepeaters(live.repeaters);
  });
}

for (const button of activityWindow) {
  button.addEventListener("click", () => {
    selectedWindow = button.dataset.window;
    selectedPoint = null;
    for (const item of activityWindow) item.setAttribute("aria-pressed", String(item === button));
    updateChartTotals();
    drawChart();
  });
}

function selectPoint(index) {
  if (index !== selectedPoint) {
    selectedPoint = index;
    drawChart();
  }
}

chart.addEventListener("pointermove", event => {
  if (!chartLayout) return;
  const {left, right, length} = chartLayout;
  const position = (event.offsetX - left) / (right - left);
  selectPoint(Math.max(0, Math.min(length - 1, Math.round(position * (length - 1)))));
});
chart.addEventListener("pointerleave", () => selectPoint(null));
chart.addEventListener("blur", () => selectPoint(null));
chart.addEventListener("keydown", event => {
  if (!chartLayout || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const last = chartLayout.length - 1;
  const current = selectedPoint ?? last;
  const next = {
    ArrowLeft: Math.max(0, current - 1), ArrowRight: Math.min(last, current + 1), Home: 0, End: last,
  };
  selectPoint(next[event.key]);
});

new ResizeObserver(drawChart).observe(chart.parentElement);
refresh();
