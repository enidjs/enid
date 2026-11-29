# The test server for pnpm test:docker: a stand-in for one Hetzner server, with Docker (in Docker),
# OpenSSH, Caddy, and the tools the server driver uses. PostgreSQL runs on it as a container on the
# host network, as a host-installed PostgreSQL would.
FROM docker:29-dind@sha256:788c403e819858c41171119a6fa32ac79431d3ea5b50596a9712a5a7db5a1679
RUN apk add --no-cache openssh-server shadow caddy curl
COPY start.sh /start.sh
RUN chmod 0755 /start.sh
ENTRYPOINT ["/start.sh"]
