FROM oven/bun:1.1.29

WORKDIR /app

COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile --production

COPY src ./src
COPY web/dist ./web/dist

CMD ["bun", "run", "src/server/server.ts"]
