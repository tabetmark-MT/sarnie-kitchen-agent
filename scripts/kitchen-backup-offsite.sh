#!/bin/bash
# Second, encrypted, off-Dropbox copy of the KITCHEN APP backups, in OneDrive (Mark, 18 Nov 2026).
#
# WHY. The agent's nightly 22:00 job writes the full kitchen database to Dropbox
# (Apps/Sarnie Social Backups) as plain JSON, and nowhere else. One Dropbox problem
# (account, deletion that syncs) would take every copy. OneDrive is a separate provider.
#
# HOW (same pattern as the OS's scripts/backup-offsite-onedrive.sh, own key):
#   - Each sarnie-backup-YYYY-MM-DD.json not yet in OneDrive -> gzip -> AES-256
#     (openssl, PBKDF2, 200,000 rounds) -> <name>.json.gz.enc. Catches up missed nights.
#   - storage/ (supplier certificates) -> one encrypted tar per day the script runs.
#   - Key ONLY in the macOS login Keychain: service "sarnie-kitchen-backup", account
#     "encryption". Never on a command line, in a file or a log (passed on fd 3).
#   - Every copy is decrypted again and checked before it is kept.
#   - Never deletes or prunes anything. Skips a backup under 1 KB (24-25 Jun empty-backup guard).
#   - Downloads Dropbox "online-only" files itself first (hydrate), 8 Dec 2026.
#   - Warns (Mac notification + exit 5) if any Dropbox backup still has no OneDrive
#     copy, or if the night's backup has not reached this Mac — never a quiet "0 new".
#   - launchd runs it 23:30 and again 09:30 (catch-up if Dropbox was late or the Mac slept).
#
# Exit 0 = ok · 4 = no key · 5 = a copy failed or did not verify.
#   bash kitchen-backup-offsite.sh            copy everything not yet in OneDrive
#   bash kitchen-backup-offsite.sh --restore  decrypt the newest copy into a temp folder, to prove it
#
# launchd can't execute under CloudStorage: the copy that runs lives in
# ~/Library/Application Support/sarnie/ — re-copy after any edit.
set -uo pipefail
SRC="$HOME/Library/CloudStorage/Dropbox/Apps/Sarnie Social Backups"
DST="$HOME/Library/CloudStorage/OneDrive-Personal/4. Sarnie Social/SARNIE OS Backups/Kitchen app"
CIPHER=(-aes-256-cbc -pbkdf2 -iter 200000 -md sha256)
stamp() { date '+%Y-%m-%d %H:%M'; }
# A failure must not sit silently in a log (18 Nov 2026): Mac notification too.
alert() { echo "$(stamp) · kitchen offsite: $1"; /usr/bin/osascript -e "display notification \"$1\" with title \"Sarnie kitchen backup\" sound name \"Basso\"" >/dev/null 2>&1 || true; }

PASS=$(security find-generic-password -s sarnie-kitchen-backup -a encryption -w 2>/dev/null) || {
  alert "no encryption key in the Keychain (sarnie-kitchen-backup / encryption)"; exit 4; }

dec() { openssl enc -d "${CIPHER[@]}" -pass fd:3 -in "$1" 3<<<"$PASS"; }

# Dropbox keeps older files "online-only". Run from launchd, gzip/tar may not
# download them ("Resource deadlock avoided", 5-6 Dec 2026). This helper turns
# on downloading for itself (setiopolicy_np: VFS_MATERIALIZE_DATALESS_FILES=3,
# PROCESS=0, ON=2) and reads each file once, so the real copy finds it local.
# Directories are walked. Exit 1 if any file could not be read.
hydrate() {
  /usr/bin/python3 -I - "$@" <<'PY'
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.setiopolicy_np(3, 0, 2) != 0:
    print("hydrate: setiopolicy_np failed, errno", ctypes.get_errno()); sys.exit(1)
def files(p):
    if os.path.isdir(p):
        for root, _, names in os.walk(p):
            for n in names: yield os.path.join(root, n)
    else:
        yield p
bad = 0
for arg in sys.argv[1:]:
    for p in files(arg):
        try:
            with open(p, 'rb') as f:
                while f.read(1 << 20): pass
        except OSError as e:
            print(f"hydrate: cannot read {p}: {e}"); bad += 1
sys.exit(1 if bad else 0)
PY
}

if [ "${1:-}" = "--restore" ]; then
  newest=$(ls -1 "$DST" 2>/dev/null | grep -E '^sarnie-backup-.*\.json\.gz\.enc$' | sort | tail -1)
  [ -n "$newest" ] || { echo "no encrypted copy in $DST"; exit 5; }
  out=$(mktemp -d)
  dec "$DST/$newest" | gunzip > "$out/${newest%.gz.enc}" || { echo "restore FAILED"; exit 5; }
  echo "restored $newest -> $out/${newest%.gz.enc} ($(wc -c < "$out/${newest%.gz.enc}" | tr -d ' ') bytes)"
  st=$(ls -1 "$DST" 2>/dev/null | grep -E '^storage-.*\.tar\.gz\.enc$' | sort | tail -1)
  if [ -n "$st" ]; then
    mkdir -p "$out/storage" && dec "$DST/$st" | tar -xzf - -C "$out/storage" || { echo "storage restore FAILED"; exit 5; }
    echo "restored $st -> $out/storage ($(find "$out/storage" -type f | wc -l | tr -d ' ') files)"
  fi
  echo "$out"; exit 0
fi

[ -d "$SRC" ] || { echo "$(stamp) · kitchen offsite: no backup folder at $SRC"; exit 5; }
mkdir -p "$DST" || { echo "$(stamp) · kitchen offsite: cannot create $DST"; exit 5; }

# The night's backup this run must find: tonight's once it is 23:00 (an hour
# after the 22:00 job), otherwise last night's. 7 Dec 2026 it had not reached
# this Mac by 23:40 and the run said "0 new" without a word — so wait up to
# 15 min for it, and if it is still not here, say so.
if [ "$(date +%s)" -ge "$(date -j -f '%Y-%m-%d %H:%M' "$(date '+%Y-%m-%d') 23:00" +%s)" ]; then
  expect=$(date '+%Y-%m-%d'); else expect=$(date -v-1d '+%Y-%m-%d'); fi
expf="sarnie-backup-$expect.json"
for _ in $(seq 1 15); do [ -e "$SRC/$expf" ] && break; sleep 60; done

copied=0; failed=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  out="$DST/$f.gz.enc"; [ -f "$out" ] && continue
  hydrate "$SRC/$f" || { echo "$(stamp) · kitchen offsite: could not download $f from Dropbox"; failed=$((failed+1)); continue; }
  size=$(wc -c < "$SRC/$f" 2>/dev/null | tr -d ' ')
  [ "${size:-0}" -ge 1024 ] || { echo "$(stamp) · kitchen offsite: $f is ${size:-0} bytes — skipped (empty-backup guard)"; failed=$((failed+1)); continue; }
  tmp="$DST/.$f.partial"
  if ! gzip -c "$SRC/$f" | openssl enc "${CIPHER[@]}" -salt -pass fd:3 -out "$tmp" 3<<<"$PASS"; then
    rm -f "$tmp"; echo "$(stamp) · kitchen offsite: encrypting $f FAILED"; failed=$((failed+1)); continue
  fi
  # Two checks: the whole file decrypts and its gzip is intact (strict), and
  # it starts like a kitchen backup (head closes the pipe early, so that one
  # runs without pipefail).
  if ! dec "$tmp" | gzip -t 2>/dev/null \
     || ! ( set +o pipefail; dec "$tmp" 2>/dev/null | gunzip 2>/dev/null | head -c 400 ) | grep -q '"source": "sarnie-kitchen-agent"'; then
    rm -f "$tmp"; echo "$(stamp) · kitchen offsite: $f did NOT verify"; failed=$((failed+1)); continue
  fi
  mv "$tmp" "$out"; copied=$((copied+1))
done <<< "$(ls -1 "$SRC" | grep -E '^sarnie-backup-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$' | sort)"

# Supplier certificates (storage/): one snapshot per day.
today=$(date '+%Y-%m-%d'); sout="$DST/storage-$today.tar.gz.enc"
if [ -d "$SRC/storage" ] && [ ! -f "$sout" ]; then
  tmp="$DST/.storage-$today.partial"
  if hydrate "$SRC/storage" && tar -C "$SRC" -czf - storage | openssl enc "${CIPHER[@]}" -salt -pass fd:3 -out "$tmp" 3<<<"$PASS" \
     && dec "$tmp" | tar -tzf - | grep -q 'storage/_manifest.json'; then
    mv "$tmp" "$sout"; copied=$((copied+1))
  else
    rm -f "$tmp"; echo "$(stamp) · kitchen offsite: storage snapshot FAILED"; failed=$((failed+1))
  fi
fi

count=$(ls -1 "$DST" | grep -cE '\.enc$'); size=$(du -sh "$DST" | cut -f1)
echo "$(stamp) · kitchen offsite: $copied new copied, encrypted and verified · $count copies held ($size)"
# Is the 22:00 Render backup still arriving? Newest file older than 36 h = it stopped.
newest=$(ls -1 "$SRC" | grep -E '^sarnie-backup-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$' | sort | tail -1)
nd=${newest#sarnie-backup-}; nd=${nd%.json}
age_h=$(( ( $(date +%s) - $(date -j -f '%Y-%m-%d %H:%M' "$nd 22:00" +%s 2>/dev/null || echo 0) ) / 3600 ))
[ "$age_h" -le 36 ] || alert "newest Dropbox backup is ${nd:-none} (${age_h}h old) — the 22:00 nightly backup has stopped"

# Nothing may be skipped quietly: every Dropbox backup must now have its OneDrive copy.
missing=0; first_missing=""
while IFS= read -r f; do
  [ -n "$f" ] || continue
  [ -f "$DST/$f.gz.enc" ] || { missing=$((missing+1)); [ -n "$first_missing" ] || first_missing=$f; }
done <<< "$(ls -1 "$SRC" | grep -E '^sarnie-backup-[0-9]{4}-[0-9]{2}-[0-9]{2}\.json$' | sort)"

problems=()
[ "$failed" -eq 0 ] || problems+=("$failed copy/copies FAILED or skipped")
[ "$missing" -eq 0 ] || problems+=("$missing Dropbox backup(s) still have no OneDrive copy (oldest $first_missing)")
[ -e "$SRC/$expf" ] || problems+=("$expf has not reached this Mac from Dropbox")
if [ "${#problems[@]}" -gt 0 ]; then
  msg=$(printf '%s; ' "${problems[@]}"); alert "${msg%; } — see kitchen-backup-offsite.log"; exit 5
fi
exit 0
