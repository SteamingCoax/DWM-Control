#!/bin/bash
# Post-remove script for the DWM Control deb package. Runs as root via dpkg.
#
# electron-builder uses this file INSTEAD of its default after-remove template,
# so the launcher-link removal from that template is reproduced here.
# ${executable} is filled in by electron-builder.

# Delete the command-line launcher link
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/usr/bin/${executable}' || true
else
    rm -f '/usr/bin/${executable}'
fi

# Remove the DWM Control udev rules
rm -f /etc/udev/rules.d/49-dwm.rules /etc/udev/rules.d/49-dwm-dfu.rules
if command -v udevadm >/dev/null 2>&1; then
    udevadm control --reload-rules 2>/dev/null || true
fi

# Remove the headless network server command and its service template.
# Not during an upgrade (dpkg runs this script with "upgrade" first): a server that is
# enabled on a headless computer has to survive the new version being installed.
if [ "$1" != "upgrade" ]; then
    if command -v systemctl >/dev/null 2>&1; then
        systemctl stop 'dwm-control-server@*.service' 2>/dev/null || true
        systemctl disable 'dwm-control-server@*.service' 2>/dev/null || true
    fi
    rm -f /usr/bin/dwm-control-server /lib/systemd/system/dwm-control-server@.service
    if command -v systemctl >/dev/null 2>&1; then
        systemctl daemon-reload 2>/dev/null || true
    fi
fi
