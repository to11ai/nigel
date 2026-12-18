#!/usr/bin/env bash
# Only the two example factories need these packages. Run on hosted Ubuntu.
set -euo pipefail

archives=$(mktemp -d "$RUNNER_TEMP/factory.XXXXXXXX")
trap 'sudo rm -rf "$archives"' EXIT
# Let APT's sandbox user reach its partial downloads.
chmod 755 "$archives"
apt=(sudo apt-get -o "Dir::Cache::archives=$archives" --no-install-recommends --reinstall -y install ffmpeg)

if [[ $1 == plan ]]; then
  sudo apt-get update --error-on=any
  # setup-node hashes a file inside the checkout. Only the signed indexes,
  # never the restored cache, supply the expected names and SHA-256 values.
  plan=$(mktemp factory.XXXXXXXX)
  "${apt[@]}" --print-uris -o Acquire::ForceHash=SHA256 |
    awk '/^\x27/ { print $4, $2 }' > "$plan"
  grep -q '^SHA256:.* ffmpeg_' "$plan"
  echo "path=$plan" >> "$GITHUB_OUTPUT"
  exit 0
fi

# Use the pinned setup-node cache in a separate store from the frozen install.
store=$(pnpm store path --silent)
[[ $store == "$RUNNER_TEMP/factory-cache/store/"* ]]
test -s "$PLAN"
case $HIT in
  true) echo 'Reusing factory packages' ;;
  false)
    echo 'Downloading factory packages'
    mkdir -p "$store"
    "${apt[@]}" --download-only
    ;;
  *) echo 'Unknown factory cache status' >&2; exit 1 ;;
esac

while read -r hash name; do
  [[ $hash =~ ^SHA256:[0-9a-f]{64}$ && $name =~ ^[a-zA-Z0-9.+%_~-]+\.deb$ ]]
  if [[ $HIT == true ]]; then
    if [[ ! -f $store/$name || -L $store/$name ]]; then
      echo "Missing or invalid factory package: $name" >&2
      exit 1
    fi
    cp "$store/$name" "$archives/$name"
  fi
  echo "${hash#SHA256:}  $archives/$name" | sha256sum --check
  if [[ $HIT == false ]]; then
    cp "$archives/$name" "$store/$name"
  fi
done < "$PLAN"
rm "$PLAN"
"${apt[@]}" --no-download
for tool in ffmpeg ffprobe; do
  [[ $(command -v "$tool") == /usr/bin/"$tool" ]]
  "$tool" -version
done
