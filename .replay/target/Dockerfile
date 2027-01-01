FROM oven/bun:1.5.0 AS web

WORKDIR /app

COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile --ignore-scripts

COPY src ./src
COPY web ./web
RUN bun run build:web

FROM oven/bun:1.5.0

WORKDIR /app

COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY --from=web /app/web/dist ./web/dist

CMD ["bun", "run", "src/server/server.ts"]
