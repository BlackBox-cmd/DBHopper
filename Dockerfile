FROM node:22-slim AS dependencies

# Build requirements for the better-sqlite3 native binding. They are kept out
# of the final image by installing dependencies in this separate stage.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json* package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

FROM node:22-slim

# mysql-client provides mysqldump and mysql binaries used for streaming migrations.
# curl is needed for Docker healthcheck probe
RUN apt-get update \
  && apt-get install -y --no-install-recommends default-mysql-client curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY src ./src

ENV DBHOPPER_DATA_DIR=/data
RUN mkdir -p /data

EXPOSE 8080
CMD ["node", "src/server.js"]
