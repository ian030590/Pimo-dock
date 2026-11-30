#!/usr/bin/env bash
set -euo pipefail
run() { docker compose exec -T pimo "$@"; }
origin="http://localhost:${PM_PUBLISH_PORT:-3000}"
curl -fsS "$origin/healthz" | jq -e '.ok == true'
[[ $(curl -sS -o /dev/null -w '%{http_code}' "$origin/setup") == 200 ]]
[[ $(run id -u) == 1000 && $(run id -g) == 1000 ]]
cid=$(docker compose ps -q pimo)
[[ $(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$cid") == true ]]
image=$(docker inspect -f '{{.Image}}' "$cid")
contents=$(docker run --rm "$image" find /app '(' -name '.env*' -o -name .git -o -name '*.pem' -o -name '*.key' -o -name tests -o -name test ')' -print)
[[ -z $contents ]]
token=$(run pm auth setup-token)
[[ $token =~ ^[A-Za-z0-9_-]{32,}$ ]]
printf '%s\n' 'smoke-value' | run pm vault set smoke
run pm vault list | jq -e 'any(.[]; .id == "smoke")'
created=$(run pm backup create)
run pm backup verify
hash=$(run sha256sum /keys/master.key)
docker compose down
docker compose up -d --wait
[[ $(run sha256sum /keys/master.key) == "$hash" ]]
run pm vault list | jq -e 'any(.[]; .id == "smoke")'
cid=$(docker compose ps -q pimo)
work=$(mktemp -d)
data_volume=
keys_volume=
cleanup() {
  if [[ -n $data_volume ]]; then docker volume rm "$data_volume" >/dev/null; fi
  if [[ -n $keys_volume ]]; then docker volume rm "$keys_volume" >/dev/null; fi
  rm -r -- "$work"
}
trap cleanup EXIT
mkdir "$work/backup-disk"
docker compose cp pimo:/data/backups "$work/backup-disk/"
(umask 077 && run cat /keys/master.key > "$work/master.key")
snapshot="$work/backup-disk/backups/${created##*/}"
# Only this snapshot is bind-mounted. Its parent stays private on the host.
chmod a+rx "$snapshot"
chmod a+r "$snapshot"/{manifest.json,pimo.sqlite}

docker compose stop --timeout 10 pimo
[[ $(docker inspect -f '{{.State.ExitCode}}' "$cid") == 0 ]]
data_volume=$(docker volume create)
keys_volume=$(docker volume create)
docker compose run --rm -T -v "$keys_volume:/keys" pimo sh -c 'set -C; umask 077; cat > /keys/master.key' < "$work/master.key"
restored_hash=$(docker compose run --rm -T -v "$keys_volume:/keys" pimo sha256sum /keys/master.key)
[[ $restored_hash == "$hash" ]]
docker compose run --rm -T -v "$data_volume:/data" -v "$snapshot:/snapshot:ro" -v "$keys_volume:/keys" \
  pimo pm backup restore --to /data --from /snapshot
docker compose run --rm -T -v "$data_volume:/data" -v "$keys_volume:/keys" pimo pm vault list | jq -e 'any(.[]; .id == "smoke")'
