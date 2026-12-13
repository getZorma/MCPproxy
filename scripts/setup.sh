#!/usr/bin/env bash
# =============================================================================
#  zorma-mcptools - install, update and back up one gateway instance
#
#  This one file is enough. Put it into an empty folder (for example /opt/zorma-mcp) and run it:
#
#    ./setup.sh --url https://mcp.example.com   first installation
#    ./setup.sh                 check an existing installation and start it again
#    ./setup.sh update          download and install the newest version (database backup first)
#    ./setup.sh backup          dump the database and copy .env to ./backups
#    ./setup.sh restore <dir>   load a backup
#    ./setup.sh status          state of the services
#    ./setup.sh logs [service]  follow the logs (app, mysql)
#    ./setup.sh admin-recover <username> [--revoke-tokens]
#                               reset a locked-out administrator and print a one-time link
#
#  Docker is installed automatically if it is missing (get.docker.com).
#
#  Options:
#    --url <https://host>       public address of the gateway, as the reverse proxy serves it.
#                               Required for the first installation; later it changes the address
#    --port <port|ip:port>      where the app listens for the reverse proxy (default 3000, on all
#                               interfaces). Use 127.0.0.1:3000 if the proxy runs on this host.
#                               A bare port listens on all interfaces: firewall it so that only
#                               the proxy can connect
#    --proxy-hops <n>           number of trusted reverse proxies in front of the app (default 1)
#    --admin-cidrs <list|none>  networks allowed to open the dashboard, e.g. 10.0.0.0/8,2001:db8::/32
#    --mcp-origins <list|none>  browser origins allowed to call /mcp/*, e.g. https://app.example.com
#    --images <file.tar.gz>     load the images from a file instead of the registry (no internet)
#    --image <name:tag>         use another image, for example from your own registry
#    --no-updater               switch the "updater" service off (updates then only with ./setup.sh update, not in the
#                               dashboard); --updater switches it on again. It has access to Docker, see docs/deployment.md
#
#  setup.sh writes docker-compose.yml, .env and the master key (secrets/master.key) itself.
#  TLS is not part of this stack: you run the reverse proxy; what it has to do is described in
#  docs/deployment.md. Own Compose changes belong in docker-compose.override.yml (kept on updates).
# =============================================================================
set -euo pipefail

ZORMA_VERSION="@@VERSION@@"
ZORMA_IMAGE_DEFAULT="@@IMAGE@@"
ZORMA_RELEASE_URL="@@RELEASE_URL@@"
[[ $ZORMA_VERSION == @@* ]] && ZORMA_VERSION=dev
# 1 = release installer with the compose file embedded (scripts/build-installer.sh),
# 0 = run from the source repository: the image is built locally
EMBEDDED=0
DOCS_URL="https://github.com/getZorma/MCPproxy/blob/main/docs/deployment.md"

say() { printf '• %s\n' "$*"; }
warn() { printf '! %s\n' "$*" >&2; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

# --- arguments --------------------------------------------------------------------
cmd=install; url=""; port=""; hops=""; admin_cidrs=""; mcp_origins=""
images_archive=""; image_override=""; restore_from=""; logs_service=""; recover_args=(); updater_mode=""
while [[ $# -gt 0 ]]; do
  case $1 in
    install) cmd=install ;;
    update) cmd=update ;;
    backup | status) cmd=$1 ;;
    restore) cmd=restore; restore_from=${2:-}; shift || true ;;
    logs) cmd=logs; [[ ${2:-} && ${2:0:1} != - ]] && { logs_service=$2; shift; } ;;
    admin-recover) cmd=admin-recover; shift; recover_args=("$@"); break ;;
    --url) url=${2:?--url needs a value}; shift ;;
    --port) port=${2:?--port needs a value}; shift ;;
    --proxy-hops) hops=${2:?--proxy-hops needs a value}; shift ;;
    --admin-cidrs) admin_cidrs=${2:?--admin-cidrs needs a value (a list or none)}; shift ;;
    --mcp-origins) mcp_origins=${2:?--mcp-origins needs a value (a list or none)}; shift ;;
    --images) images_archive=${2:?--images needs a file}; shift ;;
    --image) image_override=${2:?--image needs a value}; shift ;;
    --updater) updater_mode=on ;;
    --no-updater) updater_mode=off ;;
    -h | --help) sed -n '2,/^set -euo/p' "$0" | grep '^#' | grep -v '^# ===' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1 (help: ./setup.sh --help)" ;;
  esac
  shift
done
[[ -n $images_archive ]] && images_archive=$(realpath "$images_archive")
[[ -n $restore_from ]] && restore_from=$(realpath "$restore_from")

url=${url%/}
[[ -z $url || $url =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]+)?$ ]] ||
  die "--url must look like https://mcp.example.com (https, host, optional port, no path): $url"
[[ -z $port || $port =~ ^([0-9]{1,3}(\.[0-9]{1,3}){3}:)?[0-9]{1,5}$ ]] ||
  die "--port expects a port or ip:port, for example 127.0.0.1:3000: $port"
[[ -z $hops || $hops =~ ^([0-9]|10)$ ]] || die "--proxy-hops expects a number from 0 to 10: $hops"
[[ -z $admin_cidrs || $admin_cidrs =~ ^[0-9A-Fa-f:./,]+$ || $admin_cidrs == none ]] ||
  die "--admin-cidrs expects a comma-separated list of addresses or CIDR ranges, or none: $admin_cidrs"
[[ -z $mcp_origins || $mcp_origins =~ ^https?://[A-Za-z0-9.:,/-]+$ || $mcp_origins == none ]] ||
  die "--mcp-origins expects a comma-separated list of origins like https://app.example.com, or none: $mcp_origins"

script_dir=$(cd "$(dirname "$0")" && pwd)
repo=""
if [[ $EMBEDDED == 1 ]]; then
  dir=$script_dir
else
  # From the repository: the installation lives in <repository>/instance (ignored by git), so it
  # does not collide with the development .env in the repository root.
  repo=$(cd "$script_dir/.." && pwd)
  [[ -f $repo/docker/Dockerfile && -f $repo/compose.release.yaml ]] ||
    die "No zorma-mcptools source tree found. For a server, use the release installer."
  dir=$repo/instance
  mkdir -p "$dir"
fi
cd "$dir"

# --- helpers ----------------------------------------------------------------------
random_hex() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
env_get() { [[ -f .env ]] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }
# Sets or appends KEY=VALUE. The value reaches awk through the environment (no escaping trouble as
# with sed); the result is written with cat into the existing file, which keeps its permissions.
env_set() {
  local tmp
  tmp=$(mktemp)
  ENV_KEY=$1 ENV_VAL=$2 awk '
    BEGIN { k = ENVIRON["ENV_KEY"]; v = ENVIRON["ENV_VAL"]; done = 0 }
    index($0, k "=") == 1 { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
}
# If the user is not (yet) in the docker group, Docker runs through sudo
DOCKER_SUDO=0
docker() { if [[ $DOCKER_SUDO == 1 ]]; then sudo docker "$@"; else command docker "$@"; fi; }
compose() { docker compose "$@"; }
service_running() { [[ -n $(compose ps -q --status running "$1" 2> /dev/null) ]]; }
is_root() { [[ $(id -u) == 0 ]]; }
as_root() {
  if is_root; then "$@"; else
    command -v sudo > /dev/null || die "This needs root rights: run setup.sh as root."
    sudo "$@"
  fi
}
# Runs the mysql client in the database container as the application user
mysql_client() { compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -uzorma "$@"' sh "$@"; }

# Installs Docker Engine and the Compose plugin with the official script from get.docker.com
install_docker() {
  say "Docker is not (completely) installed - installing it from https://get.docker.com …"
  [[ -n $images_archive ]] && say "Note: this needs internet access. Without it, install Docker by hand first."
  command -v curl > /dev/null || die "curl is missing - install it (e.g. apt install curl) and run setup.sh again."
  local tmp
  tmp=$(mktemp)
  curl -fsSL https://get.docker.com -o "$tmp" || { rm -f "$tmp"; die "Could not download the Docker install script."; }
  as_root sh "$tmp" || { rm -f "$tmp"; die "Installing Docker failed. Manual: https://docs.docker.com/engine/install/"; }
  rm -f "$tmp"
  as_root systemctl enable --now docker > /dev/null 2>&1 || as_root service docker start > /dev/null 2>&1 || true
  if ! is_root; then
    as_root usermod -aG docker "$(id -un)" && say "Added user $(id -un) to the docker group (takes effect at the next login)."
  fi
  say "Docker is installed."
}

docker_ok() { command docker info > /dev/null 2>&1; }
sudo_docker_ok() { ! is_root && command -v sudo > /dev/null && sudo docker info > /dev/null 2>&1; }

check_docker() {
  if ! command -v docker > /dev/null || ! command docker compose version > /dev/null 2>&1; then
    install_docker
  fi
  if ! docker_ok && ! sudo_docker_ok; then
    say "Starting the Docker service …"
    as_root systemctl start docker > /dev/null 2>&1 || as_root service docker start > /dev/null 2>&1 || true
    for _ in $(seq 1 15); do { docker_ok || sudo_docker_ok; } && break; sleep 1; done
  fi
  docker_ok && return 0
  if sudo_docker_ok; then
    DOCKER_SUDO=1
    say "Using Docker through sudo."
    return 0
  fi
  die "No access to Docker. Run setup.sh as root or add the user to the 'docker' group."
}

# --- docker-compose.yml -------------------------------------------------------------
write_compose() {
  if [[ $EMBEDDED == 0 ]]; then
    cp "$repo/compose.release.yaml" docker-compose.yml
    return 0
  fi
  cat > docker-compose.yml << 'ZORMA_COMPOSE_EOF'
#@@COMPOSE@@
ZORMA_COMPOSE_EOF
}

# --- master key ---------------------------------------------------------------------
# Encrypts the upstream credentials and authenticator seeds in the database. It is created
# exactly once, with a new installation. A missing key of an existing installation is never
# replaced: the stored secrets could not be read with a new one.
ensure_master_key() {
  local first=$1 key=secrets/master.key
  if [[ ! -e $key ]]; then
    [[ $first == 1 ]] ||
      die "The master key $dir/$key is missing. Restore it from your backup; a new key cannot read the stored secrets."
    mkdir -p secrets
    chmod 700 secrets
    (umask 077 && head -c 32 /dev/urandom > "$key")
    say "Master key created: $dir/$key"
  fi
  # The app container runs as uid 1000 and must be the only one who can read the key
  if [[ $(stat -c '%u:%a' "$key") != 1000:400 ]]; then
    if [[ $(id -u) == 1000 ]]; then chmod 0400 "$key"; else as_root chown 1000:1000 "$key" && as_root chmod 0400 "$key"; fi
  fi
}

# --- .env ---------------------------------------------------------------------------
write_env() {
  umask 077
  cat > .env << EOF
# =====================================================================
# zorma-mcptools - start values of this instance, written by setup.sh.
# Change them with the options of setup.sh (./setup.sh --help), or edit
# this file and run ./setup.sh afterwards.
# The second secret of this instance is secrets/master.key: without it
# the stored upstream credentials and authenticators cannot be read.
# =====================================================================
ZORMA_IMAGE=${image}
# Used when the database is created; changing it later does not change the database user.
MYSQL_PASSWORD=$(random_hex)

# Public address, exactly as the browser and the MCP clients use it (https, no path)
PUBLIC_BASE_URL=${url}
# Where the app listens for your reverse proxy: "3000" = all interfaces (only the proxy may reach
# it, see the firewall note in docs/deployment.md), "127.0.0.1:3000" = this host only.
ZORMA_HTTP_BIND=${port:-3000}
# Number of trusted reverse proxies in front of the app
TRUSTED_PROXY_HOPS=${hops:-1}
# Optional: networks allowed to open the dashboard (comma-separated addresses or CIDR ranges)
ADMIN_ALLOWED_CIDRS=
# Optional: browser origins allowed to call /mcp/* (comma-separated)
MCP_ALLOWED_ORIGINS=
EOF
  umask 022
}

# Section of the .env for updates from the dashboard (service "updater", see deploy/updater)
updater_env_block() {
  cat << 'EOF'

# Updates from the dashboard (service "updater" with access to Docker). Switch on/off: ./setup.sh --updater / --no-updater
# ZORMA_DIR is the installation folder (the updater runs setup.sh update there), ZORMA_RELEASE_URL the source of new
# versions and UPDATER_TOKEN the password between the app and the updater (empty = updater off).
ZORMA_DIR=
ZORMA_UPDATER_IMAGE=
ZORMA_RELEASE_URL=
UPDATER_TOKEN=
COMPOSE_PROFILES=
EOF
}

# Updater for updates from the dashboard: on by default for release installations, afterwards the administrator's choice
# stands. An installation built from the source tree has no update source, there it stays off.
configure_updater() {
  local fresh=0
  if ! grep -q '^ZORMA_DIR=' .env; then fresh=1; updater_env_block >> .env; fi
  env_set ZORMA_DIR "$dir"
  env_set ZORMA_UPDATER_IMAGE "$updater_image"
  if [[ $EMBEDDED == 1 && $ZORMA_RELEASE_URL != @@* ]]; then env_set ZORMA_RELEASE_URL "$ZORMA_RELEASE_URL"; fi
  local mode=$updater_mode
  if [[ -z $mode && $fresh == 1 && $EMBEDDED == 1 ]]; then mode=on; fi
  if [[ $mode == on ]]; then
    [[ $EMBEDDED == 1 ]] || die "The updater needs a release installation (it runs the installer from the release)."
    env_set COMPOSE_PROFILES updater
    [[ -n $(env_get UPDATER_TOKEN) ]] || env_set UPDATER_TOKEN "$(random_hex)"
  elif [[ $mode == off ]]; then
    env_set COMPOSE_PROFILES ""
    # Without the token the dashboard knows there is no updater and says how to switch it on
    env_set UPDATER_TOKEN ""
  fi
}

# Adds values missing in older installations and applies the options
upgrade_env() {
  [[ -n $(env_get MYSQL_PASSWORD) ]] || die ".env has no MYSQL_PASSWORD. Restore .env from a backup (env.backup)."
  [[ -n $(env_get ZORMA_HTTP_BIND) ]] || env_set ZORMA_HTTP_BIND 3000
  [[ -n $(env_get TRUSTED_PROXY_HOPS) ]] || env_set TRUSTED_PROXY_HOPS 1
  grep -q '^ADMIN_ALLOWED_CIDRS=' .env || env_set ADMIN_ALLOWED_CIDRS ""
  grep -q '^MCP_ALLOWED_ORIGINS=' .env || env_set MCP_ALLOWED_ORIGINS ""
  if [[ -n $url && $url != "$(env_get PUBLIC_BASE_URL)" ]]; then
    env_set PUBLIC_BASE_URL "$url"
    say "Public address set to $url."
  fi
  [[ -n $(env_get PUBLIC_BASE_URL) ]] || die ".env has no PUBLIC_BASE_URL. Run ./setup.sh --url https://<public-host>"
  [[ -n $port ]] && env_set ZORMA_HTTP_BIND "$port"
  [[ -n $hops ]] && env_set TRUSTED_PROXY_HOPS "$hops"
  if [[ -n $admin_cidrs ]]; then env_set ADMIN_ALLOWED_CIDRS "$([[ $admin_cidrs == none ]] || echo "$admin_cidrs")"; fi
  if [[ -n $mcp_origins ]]; then env_set MCP_ALLOWED_ORIGINS "$([[ $mcp_origins == none ]] || echo "$mcp_origins")"; fi
  env_set ZORMA_IMAGE "$image"
  configure_updater
  if [[ $(env_get ZORMA_HTTP_BIND) != *:* ]]; then
    warn "The app listens on all interfaces (port $(env_get ZORMA_HTTP_BIND)). It believes the X-Forwarded-For header of"
    warn "whoever connects, so a firewall must make sure that only your reverse proxy can reach this port."
  fi
}

# Asks for the public address of a new installation unless --url gave it
ask_url() {
  [[ -n $url ]] && return 0
  [[ -t 0 && -t 1 ]] || die "The first installation needs the public address: ./setup.sh --url https://mcp.example.com"
  echo "Public address of the gateway, as your reverse proxy will serve it (https, no path)."
  read -r -p "Public address, e.g. https://mcp.example.com: " url
  url=${url%/}
  [[ $url =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]+)?$ ]] || die "Not a valid https address: $url"
}

all_images_present() {
  local img
  for img in $(compose config --images); do docker image inspect "$img" > /dev/null 2>&1 || return 1; done
}

# --- images -------------------------------------------------------------------------
provide_images() {
  if [[ -n $images_archive ]]; then
    say "Loading the images from $(basename "$images_archive") …"
    docker load -i "$images_archive" > /dev/null
  elif [[ $EMBEDDED == 0 ]]; then
    say "Building the image from the source tree (takes a few minutes the first time) …"
    docker build -q -f "$repo/docker/Dockerfile" -t "$image" \
      --build-arg ZORMA_VERSION=dev \
      --build-arg ZORMA_COMMIT="$(git -C "$repo" rev-parse --short=12 HEAD 2> /dev/null || true)" "$repo" > /dev/null
    docker build -q -t "$updater_image" "$repo/deploy/updater" > /dev/null
    compose pull -q mysql > /dev/null 2>&1 || compose pull mysql
  elif all_images_present; then
    say "The images are already present ($image)."
  else
    say "Pulling the images ($image) …"
    compose pull -q || die "Could not pull the images. For a private registry run 'docker login' first and provide the -updater image next to the app image (or use --no-updater); without internet use --images."
  fi
}

wait_healthy() {
  say "Waiting for the app …"
  local status=""
  for _ in $(seq 1 90); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$(compose ps -q app)" 2> /dev/null || true)
    [[ $status == healthy ]] && return 0
    sleep 2
  done
  compose logs --tail 40 app >&2 || true
  die "The app did not start (state: ${status:-unknown}). Logs: ./setup.sh logs app"
}

# --- first-run setup code -------------------------------------------------------------
needs_setup() { [[ $(mysql_client -N -B -e "SELECT COUNT(*) FROM users WHERE role = 'admin'" zorma 2> /dev/null || echo 1) == 0 ]]; }
# Prints the setup code from the app's log if it is still valid
valid_setup_code() {
  local log code until
  log=$(compose logs --no-log-prefix app 2> /dev/null || true)
  # The code stands alone two lines below the announcement; the last start counts
  code=$(sed -n '/one-time setup code/{n;n;p}' <<< "$log" | tail -1 | tr -d ' \r')
  until=$(grep -oE 'Valid until [0-9TZ:.-]+Z' <<< "$log" | tail -1 | awk '{print $3}' || true)
  [[ -n $code && -n $until ]] || return 1
  [[ $(date -d "$until" +%s 2> /dev/null || echo 0) -gt $(($(date +%s) + 120)) ]] || return 1
  echo "$code"
}
# While no administrator exists the app prints a one-time code at start (valid for 30 minutes)
setup_code() {
  needs_setup || return 0
  valid_setup_code && return 0
  compose restart app > /dev/null 2>&1 || return 0
  wait_healthy > /dev/null
  valid_setup_code || true
}

# --- backup / restore -----------------------------------------------------------------
backup() {
  local target
  target="backups/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$target"
  chmod 700 backups "$target"
  # --hex-blob: ids are BINARY(16). The dump includes the migration history.
  compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump -uzorma --single-transaction \
    --no-tablespaces --routines --triggers --hex-blob zorma' | gzip > "$target/zorma.sql.gz"
  gzip -t "$target/zorma.sql.gz"
  [[ $(gzip -dc "$target/zorma.sql.gz" | tail -1) == *"Dump completed"* ]] || die "The database dump is incomplete: $dir/$target"
  cp .env "$target/env.backup"
  chmod 600 "$target"/*
  say "Backup in $dir/$target"
}

backup_key_hint() {
  echo "  The master key is NOT part of the backup: keep one copy of"
  echo "    $dir/secrets/master.key"
  echo "  somewhere else than the database backups. Without it the stored upstream"
  echo "  credentials and all authenticators are lost; with both, the secrets are readable."
}

restore() {
  [[ -n $restore_from && -f $restore_from/zorma.sql.gz ]] ||
    die "Name a backup folder containing zorma.sql.gz: ./setup.sh restore backups/<timestamp>"
  gzip -t "$restore_from/zorma.sql.gz" || die "The backup file is damaged: $restore_from/zorma.sql.gz"
  service_running mysql || die "The gateway is not running. Run ./setup.sh first, then load the backup."
  [[ -e secrets/master.key ]] || die "The master key secrets/master.key is missing. Put the key the backup was made with in place first."
  local answer
  read -r -p "The current data will be replaced by the backup. Continue? [y/N] " answer
  [[ $answer == [yYjJ]* ]] || die "Cancelled."
  say "Saving the current state first …"
  backup
  compose stop app > /dev/null 2>&1
  say "Loading the database …"
  mysql_client -e 'DROP DATABASE IF EXISTS zorma; CREATE DATABASE zorma'
  gzip -dc "$restore_from/zorma.sql.gz" | mysql_client zorma
  # The app applies migrations newer than the dump and checks the master key against the data
  compose up -d > /dev/null 2>&1
  wait_healthy
  say "Backup loaded. Sign in at $(env_get PUBLIC_BASE_URL) to check it."
}

# --- install / update -----------------------------------------------------------------
install() {
  check_docker
  local first=0 previous=""
  [[ -f .env ]] || first=1
  previous=$(env_get ZORMA_IMAGE)

  if [[ -n $image_override ]]; then
    image=$image_override
  elif [[ $EMBEDDED == 1 ]]; then
    image=$ZORMA_IMAGE_DEFAULT
    # A registry chosen earlier with --image stays; only the version changes
    [[ -n $previous && ${previous%:*} != "${ZORMA_IMAGE_DEFAULT%:*}" ]] && image="${previous%:*}:${ZORMA_IMAGE_DEFAULT##*:}"
  else
    image="zorma-mcptools:dev"
  fi

  # The updater image for updates from the dashboard: same registry and version, tag with the suffix -updater
  updater_image="${image}-updater"

  if [[ $first == 1 ]]; then
    say "New installation in $dir"
    ask_url
    ensure_master_key 1
    write_env
  elif [[ $previous == "$image" ]]; then
    say "Found an installation in $dir (${image##*:}) - checking and starting it."
    ensure_master_key 0
  else
    say "Found an installation in $dir - update${previous:+ from ${previous##*:}} to ${image##*:}."
    ensure_master_key 0
  fi

  # Migrations run at start and only go forward: dump the database before the image changes
  # (an image built from the source tree keeps its tag, so there it is dumped every time)
  if [[ $first == 0 && ($previous != "$image" || $EMBEDDED == 0) ]] && service_running mysql; then
    say "Backing up the database first …"
    backup
  fi

  write_compose
  upgrade_env
  mkdir -p data/mysql
  provide_images
  say "Starting the services …"
  compose up -d --remove-orphans --quiet-pull > /dev/null 2>&1 || compose up -d --remove-orphans
  wait_healthy

  local code public bind
  public=$(env_get PUBLIC_BASE_URL); bind=$(env_get ZORMA_HTTP_BIND)
  [[ $bind == *:* ]] || bind="0.0.0.0:$bind"
  code=$(setup_code)
  echo
  if [[ $first == 1 ]]; then echo "  zorma-mcptools ${ZORMA_VERSION} is installed."; else echo "  zorma-mcptools ${ZORMA_VERSION} is running."; fi
  echo
  echo "  Public address:  ${public}"
  echo "  App listens on:  http://${bind}   <- send your reverse proxy here"
  echo
  if [[ -n $code ]]; then
    echo "  No administrator exists yet. Once the proxy is in place, open"
    echo
    echo "    ${public}/setup"
    echo
    echo "  and enter this one-time setup code (valid for 30 minutes; ./setup.sh prints a new one):"
    echo
    echo "    ${code}"
    echo
  fi
  if [[ $first == 1 ]]; then
    echo "  Reverse proxy: TLS, overwrite X-Forwarded-For, pass the public Host header, no buffering"
    echo "  for /mcp/*. The details and a go-live checklist:"
    echo "    ${DOCS_URL}"
    echo
    backup_key_hint
    echo
  fi
  [[ $EMBEDDED == 1 ]] && echo "  Update:  ./setup.sh update"
  echo "  Backup:  ./setup.sh backup"
  echo
}

# Downloads the installer of the newest version, replaces this file and runs it
self_update() {
  [[ $EMBEDDED == 1 && $ZORMA_RELEASE_URL != @@* ]] ||
    die "This installation has no update address. From the repository: git pull, then scripts/setup.sh. Otherwise get a new setup.sh and run it."
  command -v curl > /dev/null || die "curl is missing."
  local tmp latest
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  say "Looking for a new version …"
  curl -fsSL "$ZORMA_RELEASE_URL/setup.sh" -o "$tmp" || die "Download failed: $ZORMA_RELEASE_URL/setup.sh"
  bash -n "$tmp" && grep -q '^EMBEDDED=1' "$tmp" || die "The downloaded file is not a valid zorma-mcptools installer."
  latest=$(grep -m1 -E '^ZORMA_VERSION=' "$tmp" | cut -d'"' -f2)
  if [[ $latest == "$ZORMA_VERSION" ]]; then
    say "zorma-mcptools $ZORMA_VERSION is already the newest version."
    install
    return
  fi
  say "Update from $ZORMA_VERSION to $latest."
  cp "$tmp" "$script_dir/setup.sh"
  chmod +x "$script_dir/setup.sh"
  exec "$script_dir/setup.sh" install ${url:+--url "$url"} ${port:+--port "$port"} ${hops:+--proxy-hops "$hops"} \
    ${admin_cidrs:+--admin-cidrs "$admin_cidrs"} ${mcp_origins:+--mcp-origins "$mcp_origins"} \
    ${updater_mode:+--$([[ $updater_mode == on ]] || echo no-)updater}
}

case $cmd in
  install) install ;;
  update) check_docker; self_update ;;
  backup) check_docker; service_running mysql || die "The gateway is not running."; backup; echo; backup_key_hint ;;
  restore) check_docker; restore ;;
  status)
    check_docker; compose ps; echo
    echo "Public address: $(env_get PUBLIC_BASE_URL)   App listens on: $(env_get ZORMA_HTTP_BIND)" ;;
  logs) check_docker; compose logs -f --tail 100 ${logs_service:+"$logs_service"} ;;
  admin-recover)
    [[ ${#recover_args[@]} -gt 0 ]] || die "Name the account: ./setup.sh admin-recover <username> [--revoke-tokens]"
    check_docker; service_running app || die "The gateway is not running."
    compose exec app node /app/admin.mjs admin-recover "${recover_args[@]}" ;;
esac
