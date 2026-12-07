# OBS configs for the two-PC stream

Desktop (`desktop/`) captures the camera and screen and sends them over SRT to the laptop (`laptop/`), which styles the scenes and multistreams through Aitum.

These are copies of `~/.var/app/com.obsproject.Studio/config/obs-studio/basic/` from each machine, not stowed. `service.json` and the Aitum and websocket configs are left out because they hold stream keys and passwords.

Start the laptop OBS first so its SRT listeners on 9000 and 9001 are up, then start the desktop with `flatpak run com.obsproject.Studio --startstreaming`.
