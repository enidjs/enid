# PostgreSQL for the hosted beta, with its backups (ops/backup/README.md).
#
# The server's one PostgreSQL runs this image: PostgreSQL 17 with pgBackRest, which archives
# every write-ahead-log segment and takes the nightly physical backups, plus age and rclone for
# the nightly logical dumps. archive_command runs pgBackRest inside this container, which is why
# it lives in the database's image rather than beside it.
#
# Every version is pinned. To move one, change it here, rebuild, and run the restore drill
# (ops/backup/drill/run-local) before the new image goes to the server.
FROM postgres:17.11-trixie@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f

# pgBackRest from the PostgreSQL project's own apt repository (already configured in the image);
# age, rclone, and jq (for reading pgBackRest's JSON) from Debian 13.
ARG PGBACKREST_VERSION=2.60.1-1.pgdg13+1
ARG AGE_VERSION=1.2.1-1+b5
ARG RCLONE_VERSION=1.60.1+dfsg-4
ARG JQ_VERSION=1.7.1-6+deb13u4
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      "pgbackrest=${PGBACKREST_VERSION}" "age=${AGE_VERSION}" "rclone=${RCLONE_VERSION}" "jq=${JQ_VERSION}" ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o postgres -g postgres -m 0750 /var/log/pgbackrest /var/lib/pgbackrest /var/spool/pgbackrest

COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY enid-backup /usr/local/bin/enid-backup
RUN chmod 0644 /etc/pgbackrest/pgbackrest.conf && chmod 0755 /usr/local/bin/enid-backup

# Archiving is on from the first start. archive_timeout closes a segment at least every ten minutes
# while anything is written, so at most about ten minutes of writes waits to be archived (A5.1 asks
# for an hour). It was one minute: that made 1,440 segments a day on a busy server, each one a few
# requests to object storage, past the daily request cap of a free Backblaze B2 account; and a day
# of failed archiving queued 22 GiB, past archive-push-queue-max, so WAL was dropped. At ten
# minutes a whole day queues about 2.3 GiB. A restore starts this image with -c archive_mode=off
# so it never writes into the live archive.
CMD ["postgres", \
     "-c", "wal_level=replica", \
     "-c", "archive_mode=on", \
     "-c", "archive_command=pgbackrest --stanza=enid archive-push %p", \
     "-c", "archive_timeout=600", \
     "-c", "max_wal_senders=3"]
