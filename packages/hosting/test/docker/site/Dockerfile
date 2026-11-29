# A stand-in for the Enid image in pnpm test:docker: the same entrypoint modes (start, tick), a web
# server on port 3000 that answers "ok <hostname>", and psql, for the cross-site database attack.
FROM postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
COPY entry.sh respond.sh /
RUN chmod 0755 /entry.sh /respond.sh
ENTRYPOINT ["/entry.sh"]
CMD ["start"]
