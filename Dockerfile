# Build context: this repo. The contract repo is passed as the named context "contract" (see ctOS/docker-compose.yml).
# Both repos end up side by side, the same layout as on a developer machine, because package.json points to ../ctos-api-contract.
FROM node:22-alpine AS build
WORKDIR /app
COPY --from=contract . ctos-api-contract
RUN cd ctos-api-contract && rm -rf node_modules dist && npm ci && npm run build
COPY package.json package-lock.json ctos-server/
RUN cd ctos-server && npm ci
COPY . ctos-server/
RUN cd ctos-server && npm run build && npm prune --omit=dev && cd ../ctos-api-contract && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app/ctos-server
COPY --from=build /app/ctos-api-contract /app/ctos-api-contract
COPY --from=build /app/ctos-server/node_modules node_modules
COPY --from=build /app/ctos-server/dist dist
COPY --from=build /app/ctos-server/package.json .
# Named volumes mounted on /data and /simulator inherit this owner, so the unprivileged user can write the registry and key.
# ffmpeg turns the H.264 video of a device into the pictures an AI looks at (decision 0020).
RUN apk add --no-cache ffmpeg
RUN mkdir /data /simulator && chown node:node /data /simulator
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
