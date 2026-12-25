# Updater: runs updates started from the dashboard. It is the only service with access to Docker (the socket) and to
# the installation folder, and it accepts exactly two requests: report the status and "update to the newest version"
# (no free-form command). The update itself runs as a separate helper container that executes the installation's setup.sh.
FROM node:26-alpine
# bash/coreutils/curl: setup.sh; docker-cli + Compose plugin: access to the Docker service of the host
# apk upgrade: security updates for the base image; npm is not needed at runtime and ships vulnerable dependencies
RUN apk upgrade --no-cache \
    && apk add --no-cache bash coreutils curl docker-cli docker-cli-compose \
    && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY src ./src
ENV NODE_ENV=production
EXPOSE 8090
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
