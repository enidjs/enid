# The Enid site image (ops/site-image/README.md): the one image every hosted site runs. Built by
# .github/workflows/site-image.yml from a context that ops/site-image/build-context.mjs writes:
# the marketing starter's app (create-enid-app --template marketing), installed from this
# release's packed packages, with this Dockerfile, entrypoint.sh, and tick.mjs. Only the open
# framework goes in: no site's content, settings, or secrets.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 npm_config_audit=false npm_config_fund=false
COPY . .
RUN --mount=type=cache,target=/root/.npm npm ci --loglevel=error
# next build loads the app in production mode, which refuses to start without storage and a
# sign-in. These stand-ins satisfy that check; nothing connects during the build, and each
# site's real values come from its environment when its containers start.
RUN NODE_ENV=production \
    ENID_DATABASE_URL=postgres://build:build@127.0.0.1:1/build \
    ENID_ORG_ID=00000000-0000-4000-8000-000000000000 \
    ENID_PROJECT_ID=00000000-0000-4000-8000-000000000000 \
    ENID_OWNER_SECRET=build-time-stand-in-replaced-when-the-app-starts \
    npm run build \
 && npm prune --omit=dev --loglevel=error \
 && rm -rf tarballs .next/cache

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
# HOME is /tmp: the driver runs each site as its own user, with no home, on a read-only root
# filesystem where only /tmp and Next's cache are writable. One trusted proxy: the server's Caddy,
# which replaces X-Forwarded-For with the address it was reached from (the rate limits read it).
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOME=/tmp ENID_TRUSTED_PROXIES=1
# The code belongs to root, so the site cannot change it. Next's cache is a tmpfs when hosted.
COPY --from=build /app ./
RUN mkdir -p .next/cache && chown node:node .next/cache
USER node
EXPOSE 3000
ENTRYPOINT ["sh", "docker/entrypoint.sh"]
CMD ["start"]
