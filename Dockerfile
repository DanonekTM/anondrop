# Backend API image
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/anondrop ./cmd/server
# Directories the server writes to; created here because the runtime image has no shell
RUN mkdir -p /out/data/secrets /out/logs/archives

FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=build /out/anondrop /app/anondrop
COPY --from=build --chown=nonroot:nonroot /out/data /app/data
COPY --from=build --chown=nonroot:nonroot /out/logs /app/logs
COPY config.yaml /app/config.yaml
# config.yaml values can be overridden with env vars, e.g. server.host -> SERVER_HOST
ENV SERVER_HOST=0.0.0.0 \
    SERVER_ENV=production
EXPOSE 8081
VOLUME ["/app/data/secrets", "/app/logs"]
ENTRYPOINT ["/app/anondrop"]
