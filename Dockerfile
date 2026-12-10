# syntax=docker/dockerfile:1

# The relay is a single Node process with no state to keep, so the image is
# small: build the TypeScript, then run it.
#
# The relay's envelope comes from the workspace package
# `packages/remote-protocol`. In the build stage its `package.json` is copied
# before `npm ci`, so that a change to the package's own dependencies rebuilds
# the dependency layer, and its sources follow — editing them does not. In the
# runtime stage that `package.json` is what Node reads to resolve
# `@sqowe/remote-protocol/envelope`, so it is copied there too, beside the
# package's built `dist`.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/remote-protocol/package.json ./packages/remote-protocol/
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY packages/remote-protocol ./packages/remote-protocol
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/remote-protocol/package.json ./packages/remote-protocol/
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/packages/remote-protocol/dist ./packages/remote-protocol/dist
COPY loader ./loader

# The relay holds no state, so it runs as an unprivileged user.
USER node

EXPOSE 8080

# The relay token comes from the environment — never bake it into the image.
ENV RELAY_PORT=8080
ENV RELAY_HOST=0.0.0.0

# The health check asks the relay whether it is listening, rather than
# reporting success unconditionally.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.RELAY_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/node/index.js"]
