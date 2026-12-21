FROM docker.io/nginxinc/nginx-unprivileged:1.27-alpine

LABEL org.opencontainers.image.title="MASH" \
      org.opencontainers.image.description="Fullscreen sensory toy for toddlers - three.js, zero build step, zero binary assets" \
      org.opencontainers.image.source="https://github.com/initialed85/bench-mash"

COPY nginx.conf /etc/nginx/conf.d/default.conf

# Only the files the browser actually fetches. Everything else (tools/, tests, CI config, docs)
# stays out of the image — see .dockerignore.
COPY index.html style.css /usr/share/nginx/html/
COPY src/ /usr/share/nginx/html/src/
COPY vendor/ /usr/share/nginx/html/vendor/

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
