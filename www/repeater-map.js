import {
  circle, divIcon, featureGroup, latLng, latLngBounds, map as leafletMap, marker, polyline, tileLayer, tooltip,
} from "./vendor/leaflet/leaflet-src.esm.js";

function isLocation(position) {
  return Array.isArray(position) && position.length === 2 &&
    Number.isFinite(position[0]) && Math.abs(position[0]) <= 90 &&
    Number.isFinite(position[1]) && Math.abs(position[1]) <= 180;
}

function positionNearLongitude([latitude, longitude], reference) {
  // Keep short links short when the stations straddle the date line.
  return [latitude, longitude + 360 * Math.round((reference - longitude) / 360)];
}

const pinStyles = {
  direct: {size: 13, className: "map-pin", role: "Direkt gehört", zIndex: 0},
  home: {size: 17, className: "map-pin map-pin-home", role: "Eigener Repeater", zIndex: 1000},
  selected: {size: 24, className: "map-pin map-pin-selected", role: "Advertisement", zIndex: 2000},
};

function addStation(layer, position, name, kind = "direct") {
  const {size, className, role, zIndex} = pinStyles[kind];
  const icon = divIcon({className, iconSize: [size, size]});
  const pin = marker(position, {icon, title: name, zIndexOffset: zIndex});
  pin.on("add", () => pin.getElement().setAttribute("aria-label", name + ", " + role));

  const popup = document.createElement("div");
  popup.className = "map-popup";
  const station = document.createElement("strong");
  station.textContent = name;
  const description = document.createElement("small");
  description.textContent = role;
  popup.append(station, description);
  return pin.bindPopup(popup).addTo(layer);
}

function addRangeRings(layer, origin, bounds) {
  const center = latLng(origin);
  for (const distanceKm of [100, 150, 200]) {
    const radius = distanceKm * 1000;
    const ringBounds = center.toBounds(radius * 2);
    bounds.extend(ringBounds);
    circle(center, {
      radius,
      className: "map-range-ring",
      color: "#b42837",
      weight: 1.5,
      opacity: 0.9,
      fill: false,
      interactive: false,
    }).addTo(layer);
    tooltip({className: "map-range-label", direction: "center", opacity: 1, interactive: false})
      .setLatLng([ringBounds.getNorth(), center.lng])
      .setContent(distanceKm + " km")
      .addTo(layer);
  }
}

export function createRepeaterMap(dialog) {
  const canvas = dialog.querySelector("#repeater-map-canvas");
  const status = dialog.querySelector("#repeater-map-status");
  const points = featureGroup();
  const highlight = featureGroup();
  let selected = null;
  let view;
  let geometry;
  let bounds;
  let locationNotice = "";
  let tileError = false;

  function showStatus() {
    const tileNotice = tileError && !canvas.hidden ? "Einige Kartenkacheln konnten nicht geladen werden." : "";
    const message = [locationNotice, tileNotice].filter(Boolean).join(" ");
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
  }

  function startMap() {
    view = leafletMap(canvas);
    tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap-Mitwirkende</a>',
      maxZoom: 19,
      referrerPolicy: "strict-origin-when-cross-origin",
    }).on("tileerror", () => {
      tileError = true;
      showStatus();
    }).addTo(view);
    points.addTo(view);
    highlight.addTo(view);
  }

  function update(snapshot, {fit = false, selection} = {}) {
    if (!dialog.open) return;
    if (selection !== undefined) {
      selected = isLocation(selection?.location) ? selection : null;
      highlight.clearLayers();
    }
    const origin = isLocation(snapshot?.location) ? snapshot.location : null;
    const repeaters = snapshot?.repeaters ?? [];
    const peers = repeaters.filter(node => isLocation(node.location));
    if (!origin && !peers.length && !selected) {
      canvas.hidden = true;
      geometry = null;
      locationNotice = "Für die Karte liegen noch keine Standortdaten vor.";
      showStatus();
      return;
    }

    canvas.hidden = false;
    const missing = repeaters.length - peers.length;
    locationNotice = [
      origin ? "" : "Der Standort des eigenen Repeaters fehlt.",
      missing ? "Ohne Standortdaten: " + missing + " von " + repeaters.length + " direkt gehörten Repeatern." : "",
      repeaters.length ? "" : "Noch keine direkten Repeater erfasst.",
    ].filter(Boolean).join(" ");
    showStatus();
    if (!view) startMap();

    const reference = (origin ?? peers[0]?.location ?? selected.location)[1];
    const nextGeometry = JSON.stringify([
      origin, snapshot?.station,
      peers.map(node => JSON.stringify([node.name, node.location])).sort(),
    ]);
    if (nextGeometry !== geometry) {
      geometry = nextGeometry;
      points.clearLayers();
      bounds = latLngBounds([]);
      const links = [];
      if (origin) addRangeRings(points, origin, bounds);
      for (const peer of peers) {
        const position = positionNearLongitude(peer.location, reference);
        bounds.extend(position);
        if (origin) links.push([origin, position]);
        addStation(points, position, peer.name);
      }
      if (origin) {
        bounds.extend(origin);
        polyline(links, {color: "#005f73", weight: 2, opacity: 0.8, interactive: false}).addTo(points);
        addStation(points, origin, snapshot.station, "home");
      }
      if (!selected) fit = true;
    }
    if (selected && selection !== undefined) {
      const position = positionNearLongitude(selected.location, reference);
      const pin = addStation(highlight, position, selected.name, "selected");
      view.invalidateSize({pan: false});
      view.setView(position, 11, {animate: false});
      pin.openPopup();
    } else if (fit && !selected) {
      view.invalidateSize({pan: false});
      view.fitBounds(bounds, {padding: [28, 28], maxZoom: 14, animate: false});
    }
  }

  return {update};
}
