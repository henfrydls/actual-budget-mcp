# The server speaks MCP over stdio, so this image runs attached and dies with
# its client: `docker run -i --rm ...`. There is no port to expose and no
# daemon to supervise.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# Same reason as the `deps` stage below. This one only compiles TypeScript and
# never opens a database, but it installs the same tree.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Production dependencies are resolved in their own stage so the TypeScript
# compiler and the test tooling never reach the shipped layer.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# `--ignore-scripts` because of `better-sqlite3`. It has no install script of
# its own, but it ships a `binding.gyp`, and npm runs `node-gyp rebuild` for any
# package that has one. In this image that fails at `gyp ERR! find Python`,
# which is what the build log says -- the compiler is the next thing it would
# have missed, not the first. Either way there is nothing to compile:
# better-sqlite3 13 ships N-API binaries in the package, among them the ones
# Alpine needs, `prebuilds/linuxmusl-x64.node` and `linuxmusl-arm64.node`.
RUN npm ci --omit=dev --ignore-scripts

FROM node:22-alpine
WORKDIR /app

# The budget cache lives in ACTUAL_DATA_DIR. Without a volume every start
# re-downloads the whole budget from the server, which is slow and hammers it.
ENV NODE_ENV=production \
    ACTUAL_DATA_DIR=/data
RUN mkdir -p /data && chown -R node:node /data

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Proof of ownership for the MCP registry: it reads this label off the
# published image and requires it to match the name in server.json.
LABEL io.modelcontextprotocol.server.name="io.github.henfrydls/actual-budget-mcp"

USER node
VOLUME ["/data"]

# No --unhandled-rejections flag: src/utils/process-guards.ts installs the
# handler in code, so a rejected sync promise no longer kills the process.
ENTRYPOINT ["node", "dist/index.js"]
