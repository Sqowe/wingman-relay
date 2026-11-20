# syntax=docker/dockerfile:1

# The relay is a single Node process with no state to keep, so the image is
# small: build the TypeScript, then run it.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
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
