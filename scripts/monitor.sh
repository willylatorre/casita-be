#!/bin/sh
set -eu
: "${CASITA_GATEWAY_URL:?Set the private HTTPS gateway URL}"
case "$CASITA_GATEWAY_URL" in https://*) ;; *) echo "Expected HTTPS gateway URL" >&2; exit 2;; esac
# No household credentials or device details are needed for readiness.
curl --fail --silent --show-error --max-time 10 --retry 2 --retry-delay 2 "${CASITA_GATEWAY_URL%/}/ready"
printf '\n'
