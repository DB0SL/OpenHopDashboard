#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
web_dir=/var/www/openhop-userdashboard
app_dir=/opt/openhop-userdashboard
env_file=/etc/openhop-userdashboard.env
apache_site=/etc/apache2/sites-available/openhop-userdashboard.conf
collector_unit=/etc/systemd/system/openhop-userdashboard.service

printf 'API-Zugangsdaten verwaltest du mit sudoedit %s\n' "$env_file"
printf '%s\n' 'OPENHOP_API_KEY enthält den Schlüssel. OPENHOP_STATS_URL enthält die API-Adresse.'

if (( EUID != 0 )); then
    printf '%s\n' 'Starte das Update auf der openHop-VM mit sudo ./update.sh.' >&2
    exit 1
fi

if [[ ! -f "$env_file" || ! -d "$web_dir/data" ]]; then
    printf '%s\n' 'Die bestehende Installation wurde nicht vollständig gefunden. Siehe README.md für die Ersteinrichtung.' >&2
    exit 1
fi

for command in apache2ctl systemctl; do
    command -v "$command" >/dev/null || {
        printf 'Erforderliches Programm fehlt (%s).\n' "$command" >&2
        exit 1
    }
done

for source in www/index.html collector.py deploy/openhop-userdashboard.conf deploy/openhop-userdashboard.service; do
    if [[ ! -r "$project_dir/$source" || ! -f "$project_dir/$source" ]]; then
        printf 'Quelldatei fehlt oder ist nicht lesbar (%s).\n' "$source" >&2
        exit 1
    fi
done

/usr/bin/python3 - "$project_dir/collector.py" <<'PY'
import sys
from pathlib import Path

source = Path(sys.argv[1])
compile(source.read_bytes(), str(source), "exec")
PY

work_dir=$(mktemp -d)
trap 'rm -rf -- "$work_dir"' EXIT
(
    cd -- "$project_dir/www"
    find . -path ./data -prune -o -type f ! -path ./index.html -print0
) > "$work_dir/web-files"

install_config() {
    local source=$1 destination=$2
    if ! cmp -s -- "$source" "$destination"; then
        install -D -m 0644 --backup=simple --suffix=.previous -- "$source" "$destination"
    fi
}

apache_source="$project_dir/deploy/openhop-userdashboard.conf"
if ! cmp -s -- "$apache_source" "$apache_site"; then
    if [[ -e "$apache_site" ]]; then
        cp -p -- "$apache_site" "$work_dir/apache.conf"
    fi
    install_config "$apache_source" "$apache_site"
    if ! apache2ctl configtest; then
        if [[ -f "$work_dir/apache.conf" ]]; then
            install -m 0644 -- "$work_dir/apache.conf" "$apache_site"
        else
            rm -f -- "$apache_site"
        fi
        printf '%s\n' 'Apache-Konfiguration ist ungültig. Der vorherige Zustand wurde wiederhergestellt.' >&2
        exit 1
    fi
else
    apache2ctl configtest
fi

printf '%s\n' 'Installiere Dashboard und Datensammler.'
while IFS= read -r -d '' file; do
    install -CD -m 0644 -- "$project_dir/www/$file" "$web_dir/$file"
done < "$work_dir/web-files"
install -CD -m 0644 -- "$project_dir/collector.py" "$app_dir/collector.py"
install -CD -m 0644 -- "$project_dir/www/index.html" "$web_dir/index.html"
install_config "$project_dir/deploy/openhop-userdashboard.service" "$collector_unit"

printf '%s\n' 'Starte den Datensammler neu und lade Apache.'
systemctl daemon-reload
systemctl restart openhop-userdashboard.service
systemctl reload-or-restart apache2
systemctl is-active --quiet openhop-userdashboard.service
systemctl is-active --quiet apache2
printf '%s\n' 'Dashboard-Update abgeschlossen.'
