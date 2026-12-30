#!/bin/sh
# The Enid site image's entrypoint (ops/site-image/README.md). The hosting driver runs every
# site's containers from this one image, with one of two jobs:
#   start  the site: next start on port 3000, with the settings and secrets the control plane gives it
#   tick   POST $ENID_TICK_URL every 60 seconds with $ENID_TICK_SECRET (form deliveries, schedules)
set -eu

case "${1:-start}" in
  start)
    missing=""
    for name in ENID_DATABASE_URL ENID_ORG_ID ENID_PROJECT_ID ENID_RESOURCE ENID_OWNER_SECRET ENID_RECORDS_KEY; do
      eval "value=\${$name:-}"
      if [ -z "$value" ]; then missing="$missing $name"; fi
    done
    if [ -n "$missing" ]; then
      echo "The site cannot start. These are not set:$missing. The control plane gives every site these; check its settings and secrets." >&2
      exit 1
    fi
    case "${ENID_STARTER:-marketing}" in
      marketing | restaurant | salon | trades | blank) ;;
      *)
        echo "ENID_STARTER is \"$ENID_STARTER\". Use marketing, restaurant, salon, trades, or blank (default marketing)." >&2
        exit 1
        ;;
    esac
    if [ "$(printf %s "${ENID_SITE_NAME:-}" | LC_ALL=C.UTF-8 wc -m)" -gt 60 ]; then
      echo "ENID_SITE_NAME is over 60 characters. It goes in every page's title: use a shorter name." >&2
      exit 1
    fi
    case "${ENID_HOST_SIGN_IN_NAME:+name}${ENID_HOST_SIGN_IN_URL:+url}" in
      "" | nameurl) ;;
      *)
        echo "Set both ENID_HOST_SIGN_IN_NAME and ENID_HOST_SIGN_IN_URL, or neither." >&2
        exit 1
        ;;
    esac
    if [ -z "${ENID_ANTHROPIC_API_KEY:-}" ]; then
      echo "AI is off: this site has no model key (ENID_ANTHROPIC_API_KEY), so its agents do not run. Owners still edit through the CLI and approvals."
    fi
    exec node_modules/.bin/next start -H 0.0.0.0 -p "${PORT:-3000}"
    ;;
  tick)
    : "${ENID_TICK_SECRET:?Set ENID_TICK_SECRET: the site's tick secret.}"
    : "${ENID_TICK_URL:?Set ENID_TICK_URL: the site's /_enid/tick, e.g. http://<web container>:3000/_enid/tick.}"
    exec node docker/tick.mjs
    ;;
  *)
    echo "Usage: entrypoint.sh start | tick" >&2
    exit 2
    ;;
esac
