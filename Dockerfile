# One container image, two uses:
#   Google Cloud Run (TARGET=gcp, set by scripts/deploy-gcp.sh): gcp/server.mjs with Firestore, Cloud Storage, Pub/Sub, Vision
#   Anywhere else (Render, docker run, docker compose): offline mode with in-memory stand-ins
#     docker build -t fuelcloud .   &&   docker run -p 3000:3000 fuelcloud
FROM node:22-alpine
WORKDIR /app
COPY src/package.json src/package-lock.json ./src/
RUN cd src && npm ci --omit=optional --no-audit --no-fund
COPY gcp/package.json gcp/package-lock.json ./gcp/
RUN cd gcp && npm ci --no-audit --no-fund
COPY src ./src
COPY gcp ./gcp
COPY local ./local
COPY package.json ./
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["sh", "-c", "if [ \"$TARGET\" = gcp ]; then exec node gcp/server.mjs; else exec node local/server.mjs; fi"]
