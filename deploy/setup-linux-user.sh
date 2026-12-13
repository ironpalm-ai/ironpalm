#!/bin/sh
# Run the Iron Palm gate as its own Linux user, so an agent running as another user can use the gate
# but can't edit the slip or rewrite the logbook.
#
#   sudo sh deploy/setup-linux-user.sh AGENT_USER [IRONPALM_DIR]
#
# Afterwards the agent starts the gate with:
#   sudo -u ironpalm /usr/local/bin/ironpalm-gate mcp
# (or "proxy -- SERVER ARGS"), and that is the only thing sudo lets it run as the ironpalm user.
set -eu
AGENT="${1:?usage: setup-linux-user.sh AGENT_USER [IRONPALM_DIR]}"
SRC="${2:-$(cd "$(dirname "$0")/.." && pwd)}"
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
id "$AGENT" >/dev/null 2>&1 || { echo "no such user: $AGENT" >&2; exit 1; }

id ironpalm >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/ironpalm --shell /usr/sbin/nologin ironpalm
install -d -o root -g root -m 0755 /opt/ironpalm
cp -R "$SRC/bin" "$SRC/lib" "$SRC/package.json" /opt/ironpalm/
[ -f "$SRC/package-lock.json" ] && cp "$SRC/package-lock.json" /opt/ironpalm/
install -d -o root -g root -m 0755 /opt/ironpalm/assets
cp "$SRC/assets/engine.js" /opt/ironpalm/assets/
[ -d "$SRC/node_modules" ] && cp -R "$SRC/node_modules" /opt/ironpalm/
chown -R root:root /opt/ironpalm && chmod -R go-w /opt/ironpalm

# the gate's files: only the ironpalm user can read or write them
install -d -o ironpalm -g ironpalm -m 0700 /var/lib/ironpalm/gate

cat > /usr/local/bin/ironpalm-gate <<'EOF'
#!/bin/sh
export IRONPALM_HOME=/var/lib/ironpalm/gate
exec node /opt/ironpalm/bin/ironpalm.js "$@"
EOF
chmod 0755 /usr/local/bin/ironpalm-gate

# the agent may run exactly the gate's agent-side commands as ironpalm, nothing else
cat > /etc/sudoers.d/ironpalm <<EOF
$AGENT ALL=(ironpalm) NOPASSWD: /usr/local/bin/ironpalm-gate mcp, /usr/local/bin/ironpalm-gate proxy *, /usr/local/bin/ironpalm-gate check *, /usr/local/bin/ironpalm-gate run *, /usr/local/bin/ironpalm-gate status
EOF
chmod 0440 /etc/sudoers.d/ironpalm
visudo -cf /etc/sudoers.d/ironpalm

echo "Done. As the owner (not the agent), create the gate:"
echo "  sudo -u ironpalm IRONPALM_OWNER_KEY=/root/.ironpalm-owner/agent-ops.jwk /usr/local/bin/ironpalm-gate init"
echo "  (the owner key must end up somewhere the agent user can't read)"
echo "Then point the agent's MCP config at: sudo -u ironpalm /usr/local/bin/ironpalm-gate mcp"
