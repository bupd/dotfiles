# OBS stream setup

The stream runs from the desktop alone: OBS captures the screen and the camera and sends to Twitch, with Kick and YouTube going out through Aitum Multistream.

`desktop/` is a copy of `~/.var/app/com.obsproject.Studio/config/obs-studio/basic/` from the desktop, not stowed. `service.json`, the Aitum config and the websocket config are left out because they hold stream keys and passwords. `laptop/` is the earlier two-PC setup, where the desktop sent camera and screen over SRT to the laptop. It is kept for reference and no longer used.

`overlays/` is everything the scenes load as browser sources: chat, alerts, the scrolling ticker, the five themed backgrounds and frames, the starting soon and signal cut screens, and the stinger transitions. It lives at `~/.local/share/stream-overlays` and is served on port 8787 by `stream-overlays.service`, which is in `.config/systemd/user/`. `serve.py` binds to 192.168.0.5 by default, so set `OVERLAY_BIND` on another machine. The scene file points at that address and at `/home/bupd` paths for the stingers.

`overlays/README.md` covers each page, its URL parameters and the OBS dock that controls the ticker and the two screens. The stinger files can be rebuilt with `node stingers/render.mjs` from the overlays directory.

OBS needs these Flatpak plugins: Aitum Multistream, Background Removal, Advanced Masks and Source Record. Background removal on the GPU also needs a CUDA build of onnxruntime passed to the Flatpak through an override, which is not in this repo.

## Rebuilding OBS on a new machine

`desktop/flatpak/plugins.txt` lists OBS and the plugins with the versions in use, all from Flathub. Install each with `flatpak install flathub <id>`.

`desktop/user.ini` and `desktop/global.ini` are the app settings, including the Ticker dock. `desktop/flatpak/override-com.obsproject.Studio` is the Flatpak override that points background removal at a CUDA onnxruntime in `~/.local/share/obs-ort-gpu`; copy it to `~/.local/share/flatpak/overrides/com.obsproject.Studio`. The libraries themselves are about 3 GB and are not in the repo.

`service.redacted.json` and `plugin_config/aitum-multistream/config.redacted.json` show the Twitch service and the Kick and YouTube outputs with every key and server replaced by `REDACTED`. Copy them into place without the `.redacted` part and enter the real keys in OBS. The websocket config is not included at all.
