#!/usr/bin/env bash
# Exercise the hosted installer without root, the network or real media tools.
set -euo pipefail
installer=$PWD/scripts/media-tools.sh
RUNNER_TEMP=$(mktemp -d "${RUNNER_TEMP:?}/media-test.XXXXXXXX")
trap 'rm -rf "$RUNNER_TEMP"' EXIT
cd "$RUNNER_TEMP"
export GITHUB_OUTPUT=$PWD/output

pnpm() { echo "$RUNNER_TEMP/factory-cache/store/test"; }
command() { echo "/usr/bin/$2"; }
ffmpeg() { echo ffmpeg >> calls; }
ffprobe() { echo ffprobe >> calls; }
sudo() {
  case "$*" in
    'rm -rf '*) rm -rf "$3" ;;
    'apt-get update --error-on=any') echo update >> calls ;;
    *--print-uris*)
      for package in ffmpeg libavcodec; do
        digest=$(printf %s "$package" | sha256sum)
        echo "'https://example.invalid/$package' ${package}_1.deb 0 SHA256:${digest%% *}"
      done ;;
    *--download-only)
      echo download >> calls
      printf ffmpeg > "${3#*=}/ffmpeg_1.deb"
      printf libavcodec > "${3#*=}/libavcodec_1.deb" ;;
    *--no-download)
      echo install >> calls
      [[ $(cat "${3#*=}/ffmpeg_1.deb") == ffmpeg ]]
      [[ $(cat "${3#*=}/libavcodec_1.deb") == libavcodec ]] ;;
    *) exit 2 ;;
  esac
}
export -f pnpm command ffmpeg ffprobe sudo

for scenario in cold warm missing symlink corrupt; do
  : > calls
  bash "$installer" plan
  PLAN=$(tail -1 output | cut -d= -f2)
  export PLAN
  archive=$(pnpm store path)/libavcodec_1.deb
  export HIT=true
  case $scenario in
    cold) HIT=false ;;
    missing) mv "$archive" original ;;
    symlink) ln -s "$PWD/original" "$archive" ;;
    corrupt) rm "$archive"; printf libavcodeX > "$archive" ;;
  esac
  status=0
  bash "$installer" install > log 2>&1 || status=$?
  case $scenario in
    cold) expected='0 update download install ffmpeg ffprobe' ;;
    warm) expected='0 update install ffmpeg ffprobe' ;;
    *) expected='1 update' ;;
  esac
  actual="$status $(paste -sd ' ' calls)"
  if [[ $actual != "$expected" ]]; then
    echo "$scenario: expected $expected, got $actual" >&2
    cat log >&2
    exit 1
  fi
done
