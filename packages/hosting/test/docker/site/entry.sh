#!/bin/sh
case "${1:-start}" in
  start) exec nc -lk -p 3000 -e /respond.sh ;;
  tick) while :; do sleep 60; done ;;
  *) echo "usage: entry.sh start | tick" >&2; exit 2 ;;
esac
