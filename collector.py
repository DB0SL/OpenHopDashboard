#!/usr/bin/env python3
"""Read openHop stats and publish a limited, read-only view for Apache."""

import argparse
import fcntl
import hashlib
import json
import logging
import math
import os
import sqlite3
import tempfile
import time
from collections import Counter
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urljoin
from urllib.request import HTTPRedirectHandler, Request, build_opener


POLL_SECONDS = 10
HISTORY_WINDOWS = {"15m": (900, 10), "1h": (3600, 60), "24h": (86400, 300)}
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
EARTH_RADIUS_KM = 6371.0088
ADVERT_PACKET_TYPE = 4
ADVERT_HISTORY_LIMIT = 200
ADVERT_DISPLAY_LIMIT = 12
DIRECT_HISTORY_LIMIT = 2000
DIRECT_HISTORY_SECONDS = 86400
NODE_TYPES = {
    "CHAT": "Chat-Knoten",
    "CHAT_NODE": "Chat-Knoten",
    "CLIENT": "Chat-Knoten",
    "REPEATER": "Repeater",
    "ROOM": "Raumserver",
    "ROOM_SERVER": "Raumserver",
    "SENSOR": "Sensor",
}

PACKET_TYPES = {
    0: "Anfrage", 1: "Antwort", 2: "Direktnachricht", 3: "Bestätigung",
    4: "Ankündigung", 5: "Kanalnachricht", 6: "Kanaldaten", 7: "Anonyme Anfrage",
    8: "Pfadinfo", 9: "Trace", 10: "Mehrteiler", 11: "Steuerpaket", 15: "Rohdaten",
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_json(opener, url, key):
    request = Request(url, headers={"X-API-Key": key, "Accept": "application/json"})
    with opener.open(request, timeout=5) as response:
        payload = response.read(MAX_RESPONSE_BYTES + 1)
    if len(payload) > MAX_RESPONSE_BYTES:
        raise ValueError("Antwort von openHop ist zu groß")
    return json.loads(payload)


def read_stats(opener, url, key):
    stats = read_json(opener, url, key)
    if not isinstance(stats, dict) or any(
        number(stats.get(key)) is None for key in ("uptime_seconds", "rx_count", "forwarded_count")
    ):
        raise ValueError("Antwort enthält keine gültigen Betriebszähler")
    return stats


def number(value):
    if type(value) in (int, float) and math.isfinite(value):
        return value
    return None


def coordinates(location):
    if not isinstance(location, dict):
        return None
    lat = number(location.get("latitude"))
    lon = number(location.get("longitude"))
    if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    # openHop uses (0, 0) as the default for an unset location.
    return (lat, lon) if lat or lon else None


def map_position(position):
    if position is not None:
        latitude, longitude = position
        return [round(latitude, 4), round(longitude, 4)]
    return None


def distance_km(origin, target):
    if origin is None or target is None:
        return None
    lat1, lon1 = map(math.radians, origin)
    lat2, lon2 = map(math.radians, target)
    haversine = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    central_angle = 2 * math.asin(math.sqrt(min(1, max(0, haversine))))
    return round(EARTH_RADIUS_KM * central_angle, 1)


def name_or(value, default):
    if isinstance(value, str):
        name = "".join(char for char in value if char.isprintable()).strip()[:120]
        if name:
            return name
    return default


def packet_receptions(packets):
    for packet in packets:
        if isinstance(packet, dict):
            yield packet
            yield from (p for p in (packet.get("duplicates") or []) if isinstance(p, dict))


def packet_events(packets):
    recent = sorted(
        (packet for packet in packet_receptions(packets) if number(packet.get("timestamp"))),
        key=lambda packet: packet["timestamp"],
        reverse=True,
    )
    events = []
    seen = set()
    for packet in recent:
        identity = (number(packet.get("id")), packet["timestamp"])
        if identity in seen:
            continue
        seen.add(identity)
        if packet.get("transmitted") is True:
            result = "forwarded"
        elif packet.get("drop_reason") == "Duty cycle limit":
            result = "budget"
        elif packet.get("is_duplicate") is True:
            result = "duplicate"
        elif packet.get("drop_reason") in ("TX failed", "TX failed (deferred)"):
            result = "tx_failed"
        else:
            result = "received"
        route = number(packet.get("route"))
        events.append({
            "time": int(packet["timestamp"]),
            "type": PACKET_TYPES.get(number(packet.get("type")), "Funkpaket"),
            "route": {0: "Flood", 1: "Flood", 2: "Direkt", 3: "Direkt"}.get(route),
            "result": result,
        })
        if len(events) == 8:
            break
    return events


def node_type_label(node):
    contact_type = str(node.get("contact_type") or "").upper().replace(" ", "_").replace("-", "_")
    fallback_type = "Repeater" if node.get("is_repeater") else "Knoten"
    return NODE_TYPES.get(contact_type, fallback_type)


def public_snapshot(stats, sampled_at, direct_receptions=None):
    neighbors = stats.get("neighbors") or {}
    direct_receptions = direct_receptions or {}
    nodes_by_type = Counter(
        node_type_label(node)
        for node in neighbors.values()
        if (seen := number(node.get("last_seen"))) is not None and sampled_at - 3600 <= seen <= sampled_at
    )
    config = stats.get("config") or {}
    gps = stats.get("gps") or {}
    origin = coordinates(gps.get("repeater_location")) or coordinates(config.get("repeater"))
    repeaters = []
    for key, node in neighbors.items():
        if node.get("zero_hop") is not True or node.get("is_repeater") is not True:
            continue
        target = coordinates(node)
        received_at = direct_receptions.get(key.casefold())
        repeaters.append({
            "name": name_or(node.get("node_name"), "Repeater ohne Namen"),
            "rssi": number(node.get("rssi")),
            "snr": number(node.get("snr")),
            "distanceKm": distance_km(origin, target),
            "location": map_position(target),
            "lastDirectAt": int(received_at) if received_at is not None else None,
        })
    repeaters.sort(key=lambda node: (
        node["rssi"] is None, -(node["rssi"] or 0), node["name"].casefold()
    ))
    profiles = stats.get("radio_profiles") or []
    profile = profiles[0] if len(profiles) == 1 else {}
    radio_status = "unknown"
    if stats.get("modem_disconnected"):
        radio_status = "offline"
    elif stats.get("radio_status") == "ok":
        radio_status = "online"
    elif stats.get("radio_status"):
        radio_status = "offline"
    return {
        "sampledAt": sampled_at,
        "station": name_or(config.get("node_name"), "MeshCore-Repeater"),
        "location": map_position(origin),
        "radio": {
            "status": radio_status,
            "uptime": number(stats.get("uptime_seconds")),
            "noiseFloor": number(stats.get("noise_floor_dbm")),
            "crcErrors": number(stats.get("crc_error_count")),
            "txAirtimeMs": number(stats.get("current_airtime_ms")),
            "txBudgetMs": number(stats.get("max_airtime_ms")),
            "frequencyHz": number(profile.get("frequency_hz")),
            "bandwidthHz": number(profile.get("bandwidth_hz")),
            "spreadingFactor": number(profile.get("spreading_factor")),
        },
        "counters": {
            "rx": number(stats.get("rx_count")),
            "forwarded": number(stats.get("forwarded_count")),
            "floodDuplicates": number(stats.get("flood_dup_count")),
            "nodesLastHour": sum(nodes_by_type.values()),
            "nodeTypesLastHour": dict(nodes_by_type),
        },
        "repeaters": repeaters,
        "events": packet_events(stats.get("recent_packets") or []),
    }


def advert_hops(packet):
    if "original_path" not in packet:
        return None
    path = packet["original_path"]
    if isinstance(path, str):
        try:
            path = json.loads(path)
        except ValueError:
            return None
    if isinstance(path, list):
        return len(path)
    # openHop serializes a known empty RX path as null.
    return 0 if path is None else None


def advert_observations(stats, packets=None):
    neighbors = {key.casefold(): node for key, node in (stats.get("neighbors") or {}).items()}
    local_key = name_or(stats.get("public_key"), "").casefold()
    if packets is None:
        packets = stats.get("recent_packets") or []
    for packet in packet_receptions(packets):
        if packet.get("type") != ADVERT_PACKET_TYPE or packet.get("drop_reason") == "Invalid advert packet":
            continue
        received_at = number(packet.get("timestamp"))
        if received_at is None or received_at <= 0:
            continue
        try:
            payload = bytes.fromhex(packet.get("payload") or "")
        except (ValueError, TypeError):
            continue
        # The signed advert starts with 32 bytes of public key, then a 4-byte
        # origin timestamp and a 64-byte signature. Routing copies share it.
        if len(payload) < 100:
            continue
        key = payload[:32].hex()
        node = neighbors.get(key)
        if key == local_key or not node:
            continue
        yield (
            hashlib.sha256(payload).hexdigest(),
            received_at,
            name_or(node.get("node_name"), "Unbenannter Knoten"),
            node_type_label(node),
            advert_hops(packet),
            key,
        )


def record_adverts(db, observations):
    rows = (
        {
            "packet_id": packet_id, "received_at": received_at, "name": name,
            "node_type": node_type, "hops": hops, "node_key": node_key,
        }
        for packet_id, received_at, name, node_type, hops, node_key in observations
    )
    with db:
        db.executemany("""
            INSERT INTO adverts (packet_id, received_at, node_name, node_type, last_received_at, min_hops, node_key)
            VALUES (:packet_id, :received_at, :name, :node_type, :received_at, :hops, :node_key)
            ON CONFLICT(packet_id) DO UPDATE SET
                received_at = MIN(adverts.received_at, excluded.received_at),
                last_received_at = MAX(
                    COALESCE(adverts.last_received_at, adverts.received_at),
                    excluded.last_received_at
                ),
                min_hops = COALESCE(MIN(adverts.min_hops, excluded.min_hops), adverts.min_hops, excluded.min_hops),
                node_key = COALESCE(adverts.node_key, excluded.node_key)
            WHERE adverts.node_key IS NULL
                OR excluded.received_at < adverts.received_at
                OR excluded.last_received_at > COALESCE(adverts.last_received_at, adverts.received_at)
                OR (excluded.min_hops IS NOT NULL AND
                    (adverts.min_hops IS NULL OR excluded.min_hops < adverts.min_hops))
        """, rows)
        db.execute("""
            DELETE FROM adverts WHERE packet_id IN (
                SELECT packet_id FROM adverts
                ORDER BY COALESCE(last_received_at, received_at) DESC, packet_id DESC
                LIMIT -1 OFFSET ?
            )
        """, (ADVERT_HISTORY_LIMIT,))


def record_direct_receptions(db, observations):
    with db:
        db.executemany("""
            INSERT INTO direct_receptions (public_key, received_at) VALUES (?, ?)
            ON CONFLICT(public_key) DO UPDATE SET received_at = excluded.received_at
            WHERE excluded.received_at > direct_receptions.received_at
        """, ((key, received_at) for _, received_at, _, _, hops, key in observations if hops == 0))


def backfill_receptions(opener, url, key, db, stats, sampled_at):
    start_time = sampled_at - DIRECT_HISTORY_SECONDS
    history_url = urljoin(url, f"filtered_packets?type={ADVERT_PACKET_TYPE}&limit={DIRECT_HISTORY_LIMIT}&start_timestamp={start_time}")
    try:
        history = read_json(opener, history_url, key)
        if not isinstance(history, dict) or history.get("success") is not True or not isinstance(history.get("data"), list):
            raise ValueError("Keine Pakethistorie verfügbar")
        observations = list(advert_observations(stats, history["data"]))
        record_direct_receptions(db, observations)
        with db:
            db.executemany(
                "UPDATE adverts SET node_key = ? WHERE packet_id = ? AND node_key IS NULL",
                ((node_key, packet_id) for packet_id, _, _, _, _, node_key in observations),
            )
    except (OSError, ValueError, TypeError) as error:
        logging.info("openHop-Pakethistorie konnte nicht übernommen werden (%s)", type(error).__name__)


def recent_adverts(db, neighbors):
    nodes = {key.casefold(): node for key, node in neighbors.items()}
    return [
        {
            "time": int(last_received),
            "firstTime": int(first_received),
            "name": name,
            "nodeType": node_type,
            "hops": hops,
            "location": map_position(coordinates(nodes.get(node_key))),
        }
        for last_received, first_received, name, node_type, hops, node_key in db.execute("""
            SELECT COALESCE(last_received_at, received_at), received_at, node_name, node_type, min_hops, node_key
            FROM adverts
            ORDER BY COALESCE(last_received_at, received_at) DESC, packet_id DESC LIMIT ?
        """, (ADVERT_DISPLAY_LIMIT,))
    ]


def open_history(path):
    db = sqlite3.connect(path)
    db.execute("""
        CREATE TABLE IF NOT EXISTS samples (
            slot INTEGER PRIMARY KEY,
            sampled_at INTEGER NOT NULL,
            uptime REAL NOT NULL,
            rx INTEGER NOT NULL,
            forwarded INTEGER NOT NULL,
            delta_rx INTEGER,
            delta_forwarded INTEGER
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS adverts (
            packet_id TEXT PRIMARY KEY NOT NULL,
            received_at REAL NOT NULL,
            node_name TEXT NOT NULL,
            node_type TEXT NOT NULL,
            last_received_at REAL,
            min_hops INTEGER,
            node_key TEXT
        )
    """)
    columns = {column[1] for column in db.execute("PRAGMA table_info(adverts)")}
    if "last_received_at" not in columns:
        db.execute("ALTER TABLE adverts ADD COLUMN last_received_at REAL")
    if "min_hops" not in columns:
        db.execute("ALTER TABLE adverts ADD COLUMN min_hops INTEGER")
    if "node_key" not in columns:
        db.execute("ALTER TABLE adverts ADD COLUMN node_key TEXT")
    db.execute("""
        CREATE TABLE IF NOT EXISTS direct_receptions (
            public_key TEXT PRIMARY KEY NOT NULL,
            received_at REAL NOT NULL
        )
    """)
    return db


def delta(current, previous):
    return current - previous if current >= previous else None


def record_sample(db, snapshot):
    sampled_at = snapshot["sampledAt"]
    slot = sampled_at // POLL_SECONDS * POLL_SECONDS
    counters = snapshot["counters"]
    uptime = snapshot["radio"]["uptime"]
    rx, forwarded = counters["rx"], counters["forwarded"]
    previous = db.execute(
        "SELECT sampled_at, uptime, rx, forwarded FROM samples WHERE slot = ?",
        (slot - POLL_SECONDS,),
    ).fetchone()
    delta_rx = delta_forwarded = None
    if previous:
        elapsed = sampled_at - previous[0]
        if 5 <= elapsed <= 15 and abs((uptime - previous[1]) - elapsed) <= 5:
            delta_rx = delta(rx, previous[2])
            delta_forwarded = delta(forwarded, previous[3])
    with db:
        db.execute(
            "INSERT OR REPLACE INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)",
            (slot, sampled_at, uptime, rx, forwarded, delta_rx, delta_forwarded),
        )
        db.execute("DELETE FROM samples WHERE slot < ?", (slot - 172800,))
    return slot


def series_for(points, latest, seconds, bucket):
    end = latest // bucket * bucket
    series = []
    for time_end in range(end - seconds + bucket, end + 1, bucket):
        intervals = [
            points.get(slot, (None, None))
            for slot in range(time_end - bucket + POLL_SECONDS, time_end + 1, POLL_SECONDS)
        ]
        totals = [
            sum(values) if all(value is not None for value in values) else None
            for values in zip(*intervals)
        ]
        series.append([time_end, *totals])
    return {"bucketSeconds": bucket, "points": series}


def history_snapshot(db, latest):
    points = {
        slot: (rx, forwarded)
        for slot, rx, forwarded in db.execute(
            "SELECT slot, delta_rx, delta_forwarded FROM samples WHERE slot > ? AND slot <= ?",
            (latest - 86400 - 300, latest),
        )
    }
    return {
        period: series_for(points, latest, seconds, bucket)
        for period, (seconds, bucket) in HISTORY_WINDOWS.items()
    }


def publish_json(path, data):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=path.parent, prefix=f".{path.name}.", mode="w", encoding="utf-8", delete=False
        ) as handle:
            temporary = Path(handle.name)
            json.dump(data, handle, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            handle.write("\n")
        temporary.chmod(0o644)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def collect_once(opener, url, key, db, web_dir, *, backfill=False):
    sampled_at = int(time.time())
    stats = read_stats(opener, url, key)
    if backfill:
        backfill_receptions(opener, url, key, db, stats, sampled_at)
    observations = list(advert_observations(stats))
    record_direct_receptions(db, observations)
    direct_receptions = dict(db.execute("SELECT public_key, received_at FROM direct_receptions"))
    snapshot = public_snapshot(stats, sampled_at, direct_receptions)
    latest = record_sample(db, snapshot)
    record_adverts(db, observations)
    snapshot["adverts"] = recent_adverts(db, stats.get("neighbors") or {})
    publish_json(web_dir / "history.json", history_snapshot(db, latest))
    publish_json(web_dir / "live.json", snapshot)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--web-dir", type=Path, default=Path("/var/www/openhop-userdashboard/data"))
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/openhop-userdashboard"))
    parser.add_argument("--once", action="store_true", help="einen Abruf ausführen")
    args = parser.parse_args()
    key = os.environ.get("OPENHOP_API_KEY")
    if not key:
        parser.error("OPENHOP_API_KEY fehlt")
    url = os.environ.get("OPENHOP_STATS_URL", "http://127.0.0.1:8000/api/stats")
    logging.basicConfig(format="%(levelname)s %(message)s", level=logging.INFO)
    args.state_dir.mkdir(parents=True, exist_ok=True)
    args.web_dir.mkdir(parents=True, exist_ok=True)
    opener = build_opener(NoRedirect)
    with (args.state_dir / "collector.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("Für dieses Zustandsverzeichnis läuft bereits ein Datensammler")
        db = open_history(args.state_dir / "history.sqlite3")
        try:
            last_error = None
            backfill = True
            while True:
                try:
                    collect_once(opener, url, key, db, args.web_dir, backfill=backfill)
                    backfill = False
                    if last_error is not None:
                        logging.info("openHop liefert wieder gültige Daten")
                    if args.once:
                        return 0
                    last_error = None
                except (URLError, OSError, ValueError, TypeError, AttributeError) as error:
                    message = f"HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__
                    if message != last_error or args.once:
                        logging.warning("Datenerfassung fehlgeschlagen (%s)", message)
                    if args.once:
                        return 1
                    last_error = message
                time.sleep(POLL_SECONDS - time.time() % POLL_SECONDS)
        finally:
            db.close()


if __name__ == "__main__":
    raise SystemExit(main())
