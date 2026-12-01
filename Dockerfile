# Containerised offline version (same code, in-memory AWS stand-ins).
#   docker build -t fuelcloud .   &&   docker run -p 3000:3000 fuelcloud
FROM node:22-alpine
WORKDIR /app
COPY src/package.json src/package-lock.json ./src/
RUN cd src && npm ci --omit=optional --no-audit --no-fund
COPY src ./src
COPY local ./local
COPY package.json ./
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["node", "local/server.mjs"]
