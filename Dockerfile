FROM node:22-alpine

# System dependencies available to all workers.
# apk upgrade pulls in OS security fixes published since the node image was built.
RUN apk upgrade --no-cache && apk add --no-cache jq

WORKDIR /app

# Install base dependencies exactly as locked
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# jq binary used by lib/filter.js
ENV JQ_PATH=/usr/bin/jq

# Shared libraries available to all workers at /app/lib/
COPY lib/ ./lib/

# Bootstrap is the entrypoint — worker images inherit this
COPY bootstrap.js ./

# Conductor config — overridden at runtime or in worker image
ENV CONDUCTOR_SERVER_URL="http://localhost:8080/api"
ENV CONDUCTOR_KEY_ID=""
ENV CONDUCTOR_KEY_SECRET=""

# Concurrency — overridden per deployment
ENV WORKER_CONCURRENCY="5"

# Task domain(s) — blank means poll the default (un-domained) queue.
# A comma-separated list is polled in priority order, e.g. "priority,NO_DOMAIN".
ENV WORKER_DOMAIN=""

# Worker images must set this to their worker file path
ENV WORKER_MODULE=""

CMD ["node", "bootstrap.js"]
