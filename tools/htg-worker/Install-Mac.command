#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
WORKER_DIR="$PWD"
echo 'HT-GROUP Worker - macOS / Kiri'
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
  expected=efa89acd6fa0223b417a23d36e86eaa3f03c32f5ec348b15ab9a0ac703ef1282
elif [ "$(uname -m)" = x86_64 ]; then
  arch=x86_64
  expected=3e5edd4b944a5de487cdecf3c3900e5c072e4744a58cb121817aeb9b6953e03d
else
  echo 'Mac architecture not supported'; exit 1
fi
installer="$WORKER_DIR/kiri/Kiri-0.3.0-$arch.dmg"
[ -f "$installer" ] || { echo 'Thieu bo cai Kiri. Hay giai nen lai ZIP.'; exit 1; }
actual="$(shasum -a 256 "$installer" | awk '{print $1}')"
[ "$actual" = "$expected" ] || { echo 'Kiri SHA-256 khong khop. Khong cai dat.'; exit 1; }
echo "KIRI_INSTALLER_OK $arch $actual"
# Finder launches do not always inherit the terminal PATH.
export PATH="$HOME/.kiri/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
kiri_ready() {
  command -v docker >/dev/null &&
    docker --context kiri info >/dev/null 2>&1 &&
    docker --context kiri compose version >/dev/null 2>&1
}
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}
install_launch_agent() {
  local support_dir="$HOME/.htg-worker"
  local autostart_sh="$support_dir/autostart.sh"
  local agents_dir="$HOME/Library/LaunchAgents"
  local logs_dir="$HOME/Library/Logs/HTGroupWorker"
  local plist="$agents_dir/com.htgroup.worker.plist"
  local quoted_worker_dir
  quoted_worker_dir="$(printf '%q' "$WORKER_DIR")"

  mkdir -p -m 700 "$support_dir" "$logs_dir"
  mkdir -p "$agents_dir"

  cat > "$autostart_sh" <<EOF
#!/bin/bash
set -u
export PATH="\$HOME/.kiri/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
WORKER_DIR=$quoted_worker_dir
kiri_ready() {
  command -v docker >/dev/null 2>&1 &&
    docker --context kiri info >/dev/null 2>&1 &&
    docker --context kiri compose version >/dev/null 2>&1
}
if ! kiri_ready; then
  if [ -d /Applications/Kiri.app ]; then
    open -g -j -a /Applications/Kiri.app >/dev/null 2>&1 || open -a /Applications/Kiri.app || true
  elif [ -d "\$HOME/Applications/Kiri.app" ]; then
    open -g -j -a "\$HOME/Applications/Kiri.app" >/dev/null 2>&1 || open -a "\$HOME/Applications/Kiri.app" || true
  else
    open -g -j -a Kiri >/dev/null 2>&1 || open -a Kiri || true
  fi
  for _ in \$(seq 1 40); do
    kiri_ready && break
    sleep 3
  done
fi
if ! kiri_ready; then
  echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) AUTOSTART_KIRI_NOT_READY"
  exit 1
fi
if [ -d "\$WORKER_DIR" ] && [ -f "\$WORKER_DIR/compose.yml" ]; then
  if (cd "\$WORKER_DIR" && docker --context kiri compose -p htg-worker up -d worker); then
    echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) AUTOSTART_WORKER_UP_OK"
    exit 0
  fi
fi
cid="\$(docker --context kiri ps -aq --filter label=com.docker.compose.project=htg-worker --filter label=com.docker.compose.service=worker | head -n 1)"
if [ -n "\$cid" ]; then
  docker --context kiri start "\$cid" >/dev/null && exit 0
fi
echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) AUTOSTART_WORKER_MISSING"
exit 1
EOF
  chmod 700 "$autostart_sh"

  local esc_script esc_log esc_path
  esc_script="$(xml_escape "$autostart_sh")"
  esc_log="$(xml_escape "$logs_dir/autostart.log")"
  esc_path="$(xml_escape "$HOME/.kiri/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin")"

  cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.htgroup.worker</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$esc_script</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$esc_path</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$esc_log</string>
  <key>StandardErrorPath</key>
  <string>$esc_log</string>
</dict>
</plist>
EOF
  chmod 644 "$plist"
  plutil -lint "$plist" >/dev/null

  local uid
  uid="$(id -u)"
  launchctl bootout "gui/$uid" "$plist" >/dev/null 2>&1 || true
  launchctl enable "gui/$uid/com.htgroup.worker" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$uid" "$plist" >/dev/null 2>&1 || launchctl load -w "$plist" >/dev/null 2>&1 || true
  echo "AUTOSTART_LAUNCHAGENT_OK $plist"
}

if [ "${1:-}" = --check ]; then
  kiri_ready || { echo 'Kiri chua san sang'; exit 2; }
  docker --context kiri compose -p htg-worker config --quiet
  echo 'KIRI_ENGINE_AND_COMPOSE_OK'
  exit 0
fi
if ! kiri_ready; then
  if [ ! -d /Applications/Kiri.app ] && [ ! -d "$HOME/Applications/Kiri.app" ]; then
    echo 'Mo bo cai Kiri da co trong ZIP. Keo Kiri vao Applications.'
    open "$installer"
    read -r -p 'Sau khi cai xong, nhan Enter de tiep tuc.'
  fi
  open -a Kiri || { echo 'Hay mo Kiri tu Applications.'; exit 1; }
  echo 'Hoan tat cai dat lan dau cua Kiri (Docker tools va Linux VM).'
  read -r -p 'Khi Kiri bao Ready, nhan Enter.'
  kiri_ready || { echo 'Kiri chua san sang. Hay mo Kiri va chay lai file nay.'; exit 1; }
fi
echo 'Chi cap nhat khi Worker khong dang xu ly video.'
read -r -p 'Nhan Enter de cai / cap nhat, Ctrl+C de huy.'
docker --context kiri compose -p htg-worker build --builder kiri-build worker
docker --context kiri compose -p htg-worker run --rm worker preflight
pair_env=()
[ -n "${HTG_PAIR_CODE:-}" ] && pair_env+=(-e HTG_PAIR_CODE)
[ -n "${HTG_PAIR_EMAIL:-}" ] && pair_env+=(-e HTG_PAIR_EMAIL)
[ -n "${HTG_PAIR_PASSWORD:-}" ] && pair_env+=(-e HTG_PAIR_PASSWORD)
[ -n "${HTG_WORKER_SERVER:-}" ] && pair_env+=(-e HTG_WORKER_SERVER)
pair_flags=()
[ "${HTG_PAIR_FORCE:-}" = "1" ] && pair_flags+=(--force)
docker --context kiri compose -p htg-worker run --rm ${pair_env[@]+"${pair_env[@]}"} worker pair --platform darwin --name "$(scutil --get ComputerName 2>/dev/null || hostname)" ${pair_flags[@]+"${pair_flags[@]}"}
docker --context kiri compose -p htg-worker up -d worker
install_launch_agent
docker --context kiri compose -p htg-worker ps
echo 'Worker va AI Gateway cuc bo da duoc cau hinh tu khoi dong cung macOS.'
echo 'Kiem tra trang thai Online tren cong nhan vien hoac Admin > Chi tiet nhan vien > HT-GROUP Worker.'
echo 'Giong doc duoc xu ly qua API giong doc rieng ben ngoai (khong can cai Voicebox tren may nay).'
read -r -p 'Nhan Enter de dong...'
