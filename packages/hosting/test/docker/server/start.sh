#!/bin/sh
# Starts sshd (root, by key only), Caddy (with an empty configuration), then Docker.
set -eu
ssh-keygen -A >/dev/null
# Alpine locks root's password; a locked account cannot log in even by key.
usermod -p '*' root
mkdir -p /root/.ssh
chmod 0700 /root/.ssh
printf '%s\n' "$AUTHORIZED_KEY" > /root/.ssh/authorized_keys
chmod 0600 /root/.ssh/authorized_keys
cat > /etc/ssh/sshd_config.d/enid-test.conf <<'CONF'
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
# The database driver reaches PostgreSQL through a local forward; nothing else is forwarded.
AllowTcpForwarding local
PermitOpen 127.0.0.1:5432
CONF
/usr/sbin/sshd
mkdir -p /etc/caddy
printf '{\n\tadmin localhost:2019\n}\n' > /etc/caddy/Caddyfile
caddy start --config /etc/caddy/Caddyfile --adapter caddyfile >/var/log/caddy.log 2>&1
exec dockerd-entrypoint.sh
