# Iron Palm gate in a container, so the agent never shares a filesystem with the logbook.
#
#   docker build -f deploy/Dockerfile -t ironpalm .
#   docker volume create ironpalm-gate
#   docker run --rm -v ironpalm-gate:/gate -v ~/.ironpalm-owner:/owner ironpalm init --key /owner/agent-ops.jwk
#
# Then give the agent this instead of a raw shell (MCP config "command"/"args"):
#   docker run -i --rm -v ironpalm-gate:/gate -v ~/.kube:/home/node/.kube:ro ironpalm mcp
#
# The agent can start the container but not open the volume, so it can't edit the slip or rewrite the
# logbook. Keep the owner key out of this volume (it lives in ~/.ironpalm-owner on the owner's machine).
# Set KUBECTL_VERSION="" to build without kubectl.
FROM node:22-alpine
ARG KUBECTL_VERSION=v1.31.4
RUN if [ -n "$KUBECTL_VERSION" ]; then \
      wget -qO /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl" && chmod +x /usr/local/bin/kubectl; \
    fi
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY bin ./bin
COPY lib ./lib
COPY assets/engine.js ./assets/engine.js
ENV IRONPALM_HOME=/gate
RUN mkdir -p /gate && chown node:node /gate
VOLUME /gate
USER node
ENTRYPOINT ["node", "/app/bin/ironpalm.js"]
CMD ["help"]
