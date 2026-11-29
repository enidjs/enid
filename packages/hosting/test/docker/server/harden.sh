#!/bin/sh
# What the README asks of a real server, applied to the test server so the tests can check it:
# PostgreSQL admits the superuser and the drivers' short-lived logins from loopback only and sites' logins (members of enid_app) from
# the Docker networks only; the Docker networks reach nothing on the host but PostgreSQL.
set -eu
mkdir -p /etc/enid-test
cat > /etc/enid-test/pg_hba.conf <<'HBA'
local all all trust
host all postgres,"/^enid_s_[a-z0-9_]+__(admin|restore)$" 127.0.0.1/32 scram-sha-256
host all +enid_app 172.16.0.0/12 scram-sha-256
host all all 0.0.0.0/0 reject
host all all ::/0 reject
HBA
chmod 0644 /etc/enid-test/pg_hba.conf
# Containers on the sites' networks: replies, and new connections to PostgreSQL; nothing else to the host.
for bridge in 'br-+' docker0; do
  iptables -I INPUT 1 -i "$bridge" -j DROP
  iptables -I INPUT 1 -i "$bridge" -p tcp --dport 5432 -j ACCEPT
  iptables -I INPUT 1 -i "$bridge" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
done
