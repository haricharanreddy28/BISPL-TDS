# BARG TDS Manager - application image.
# Java is installed because the official FVU is a Java utility. The FVU jar itself is NOT included in this image:
# the operator mounts it at /opt/fvu/fvu.jar (see README, "Installing the official FVU").
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG JAVA_PKG=openjdk-17-jre-headless
RUN apt-get update \
 && apt-get install -y --no-install-recommends ${JAVA_PKG} ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY specs ./specs
COPY public ./public
RUN useradd --system --uid 10001 --home /app barg && mkdir -p /app/data && chown -R barg /app/data
USER barg
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
