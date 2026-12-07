#!/bin/sh
# Adds the chat and alert overlays to the laptop OBS as two browser sources.
# Run on the laptop (bluefin-dakota) with OBS stopped. It backs the scene file up first.
#
#   DRY_RUN=1                    build the result in a temp file, print the summary, change nothing
#   OVERLAY_SCENES=recieve,cam   scenes that get the overlays (default below)
#   OVERLAY_BASE=http://host:port
set -eu

CFG="$HOME/.var/app/com.obsproject.Studio/config/obs-studio"
J="$CFG/basic/scenes/Untitled.json"
BASE="${OVERLAY_BASE:-http://192.168.0.5:8787}"
SCENES="${OVERLAY_SCENES:-recieve,cam,screen,Main}"
DRY="${DRY_RUN:-0}"

[ -f "$J" ] || { echo "scene file not found: $J" >&2; exit 1; }
if [ "$DRY" != 1 ] && pgrep -x obs >/dev/null; then
  echo "OBS is running. Stop it first, OBS rewrites this file on exit." >&2
  exit 1
fi

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

jq --arg base "$BASE" --arg scenes "$SCENES" \
   --arg chat_uuid "$(cat /proc/sys/kernel/random/uuid)" \
   --arg alerts_uuid "$(cat /proc/sys/kernel/random/uuid)" '
  def browser($name; $uuid; $page; $prev):
    { prev_ver: $prev, name: $name, uuid: $uuid, id: "browser_source", versioned_id: "browser_source",
      settings: {
        url: ($base + "/" + $page), width: 1920, height: 1080,
        css: "body { background-color: rgba(0, 0, 0, 0); margin: 0px auto; overflow: hidden; }",
        shutdown: false, restart_when_active: false, reroute_audio: false
      },
      mixers: 0, sync: 0, flags: 0, volume: 1.0, balance: 0.5, enabled: true, muted: false,
      "push-to-mute": false, "push-to-mute-delay": 0, "push-to-talk": false, "push-to-talk-delay": 0,
      hotkeys: {}, deinterlace_mode: 0, deinterlace_field_order: 0,
      monitoring_type: 0, monitoring_enabled: false, private_settings: {} };

  # Full canvas at 0,0. Locked so the transparent layer does not grab clicks in the preview.
  def item($name; $uuid; $id):
    { name: $name, source_uuid: $uuid, visible: true, locked: true, rot: 0.0,
      scale_ref: {x: 1920.0, y: 1080.0}, align: 5, bounds_type: 0, bounds_align: 0, bounds_crop: false,
      crop_left: 0, crop_top: 0, crop_right: 0, crop_bottom: 0, id: $id, group_item_backup: false,
      pos: {x: 0.0, y: 0.0}, pos_rel: {x: -1.7777777910232544, y: -1.0},
      scale: {x: 1.0, y: 1.0}, scale_rel: {x: 1.0, y: 1.0},
      bounds: {x: 0.0, y: 0.0}, bounds_rel: {x: 0.0, y: 0.0},
      scale_filter: "disable", blend_method: "default", blend_type: "normal",
      show_transition: {duration: 300}, hide_transition: {duration: 300}, private_settings: {} };

  (.sources[0].prev_ver // 0) as $prev
  | ($scenes | split(",") | map(select(length > 0))) as $want
  | if any(.sources[]; .name == "Overlay Chat" or .name == "Overlay Alerts")
    then error("Overlay Chat / Overlay Alerts already exist, nothing to do")
    else . end
  | if (.resolution.x != 1920 or .resolution.y != 1080)
    then error("canvas is not 1920x1080, item placement would be wrong")
    else . end
  # Items later in the list draw on top: chat first, alerts above it.
  | .sources |= map(
      if .id == "scene" and (.name as $n | $want | index($n)) then
        (.settings.id_counter // 0) as $c
        | .settings.items += [item("Overlay Chat"; $chat_uuid; $c + 1), item("Overlay Alerts"; $alerts_uuid; $c + 2)]
        | .settings.id_counter = $c + 2
      else . end)
  | .sources += [browser("Overlay Chat"; $chat_uuid; "chat.html"; $prev), browser("Overlay Alerts"; $alerts_uuid; "alerts.html"; $prev)]
' "$J" > "$TMP"

jq -e '.sources | length > 0' "$TMP" >/dev/null

echo "result:"
jq -r '.sources[] | select(.id == "scene") | "  \(.name): \([.settings.items[].name] | join(" < "))"' "$TMP"
jq -r '.sources[] | select(.id == "browser_source") | "  source \(.name) -> \(.settings.url)"' "$TMP"

if [ "$DRY" = 1 ]; then
  echo "dry run, $J not changed"
  exit 0
fi

BAK="$J.before-overlays-$(date +%Y%m%d-%H%M%S)"
cp -p "$J" "$BAK"
cat "$TMP" > "$J"
echo "written. backup: $BAK"
