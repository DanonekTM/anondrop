<div align="center">
  <img src="/images/logo.png" alt="AnonDrop Logo" width="200">
</div>

# AnonDrop.link

A secure secret sharing service that allows users to share encrypted messages with expiry options and custom names.

## Screenshots

### Frontend Interface

![AnonDrop Frontend](/images/anondrop-home.png)
_The main interface where users can create and share encrypted secrets_

### Server Logs

![AnonDrop Server](/images/anondrop-server.png)
_Server logs showing the application's runtime information and request handling_

## Features

- Create encrypted secrets with passwords
- Optional custom names for secrets (10-32 letters and numbers)
- Time-based expiry (10 minutes, 30 minutes, 1 hour, 1 day, or 7 days)
- Burn after reading (single view) functionality; unopened secrets are deleted after 7 days
- Cloudflare Turnstile captcha protection
- Client-side and server-side encryption
- Modern Next.js frontend
- REST API with JSON endpoints
- Optional rate limiting with Redis
- File-based storage for secrets

## Project Structure

```
.
├── cmd/                   # Application entry points
├── internal/              # Internal application code
├── web/                   # Next.js Frontend application
├── data/                  # Data storage
│   └── secrets/           # Encrypted secrets storage
└── logs/                  # Application logs
```

## Requirements

- Go 1.26 or later
- Node.js 20.9 or later (required by Next.js 16)
- Redis (optional, for rate limiting; tested with 5.0 and 7)
- Or just Docker with Compose v2 (see [Docker](#docker-recommended))

## Development Setup

### Local Development (Direct)

1. **Backend Setup**:

   ```bash
   # Install Go dependencies
   go mod download

   # Create necessary directories
   mkdir -p data/secrets logs

   # Start Redis (optional, only needed if you want rate limiting)
   redis-server

   # Run the backend (reads .env and config.yaml from the current directory)
   go run ./cmd/server
   ```

2. **Frontend Setup**:

   ```bash
   # Navigate to frontend directory
   cd web

   # Install dependencies
   npm install

   # Start development server
   npm run dev
   ```

### Running Tests

1. **Backend Tests**:

   ```bash
   # Run all Go tests (with the race detector)
   go test -race ./cmd/... ./internal/...

   # Run tests for a specific package
   go test ./internal/encryption -v
   go test ./internal/api/handlers -v

   # Check Go dependencies for known vulnerabilities
   go run golang.org/x/vuln/cmd/govulncheck@latest ./cmd/... ./internal/...
   ```

   Use `./cmd/... ./internal/...` rather than `./...`: after `npm install`, `web/node_modules` contains a stray Go package that `./...` would pick up.

2. **Frontend Tests**:

   ```bash
   # Navigate to frontend directory
   cd web

   # Run Jest tests
   npm run test

   # Run tests in watch mode
   npm run test -- --watch

   # Lint (ESLint CLI; Next.js 16 removed `next lint`) and check dependencies
   npm run lint
   npm audit
   ```

## Configuration

### Environment Variables (.env)

Create a `.env` file in the root directory:

```env
# Server Encryption (Required; the server will not start without it)
# Generate one with: openssl rand -base64 32
SERVER_ENCRYPTION_KEY=your-secure-encryption-key

# Redis Configuration (Optional)
REDIS_PASSWORD=your-redis-password
REDIS_USERNAME=your-redis-username

# Cloudflare Turnstile (Required)
CAPTCHA_SECRET_KEY=your-captcha-secret

# Docker only: frontend site key (baked in at build time) and host port
NEXT_PUBLIC_TURNSTILE_SITE_KEY=your-turnstile-site-key
ANONDROP_PORT=8080
```

The server refuses to start if `SERVER_ENCRYPTION_KEY` is empty, or if it still holds the example value while `server.env` is `production`. Keep this key safe and stable: every stored secret is encrypted with it (see [Upgrading](#upgrading-from-an-earlier-version) before changing it).

### Application Configuration (config.yaml)

The `config.yaml` file contains application settings including:

- Server configuration
- Security settings
- Rate limiting rules (when Redis is enabled)
- Secret storage settings
- Logging configuration
- `server.trusted_proxies`: the proxies allowed to tell the backend the visitor's real IP through `X-Forwarded-For` (default: `127.0.0.1` and `::1`, i.e. nginx on the same machine). The rate limiter and captcha use that IP. Requests from any other address have their `X-Forwarded-For` ignored, so list only your own proxy here, never a whole network.

Every value can be overridden with an environment variable: uppercase the key path and replace dots with underscores. For example, `server.host` becomes `SERVER_HOST`, and `rate_limit.enabled` becomes `RATE_LIMIT_ENABLED`. Lists are comma-separated (`SERVER_TRUSTED_PROXIES=10.0.0.5,10.0.0.6`). Watch out on Kubernetes: it sets variables like `REDIS_PORT=tcp://...` for services named `redis`, which would override `redis.port` and stop the server from starting. Name the Redis service something else there.

### Frontend Configuration

The frontend configuration is detailed in the [web/README.md](web/README.md) file, which includes:

- Environment setup (.env.local)
- Development instructions
- Production build steps
- Nginx configuration
- Project structure
- Features overview
- Development notes

## Production Deployment

### Docker (recommended)

```bash
cp .env.example .env
# Edit .env: set SERVER_ENCRYPTION_KEY (openssl rand -base64 32), your Turnstile keys
# (CAPTCHA_SECRET_KEY, NEXT_PUBLIC_TURNSTILE_SITE_KEY) and optionally ANONDROP_PORT
docker compose up -d --build
```

This runs three containers: `web` (nginx serving the frontend and proxying `/api`), `backend` (the Go API) and `redis` (rate limiting). The site is served over plain HTTP on `ANONDROP_PORT` (default 8080).

- **HTTPS:** put a TLS reverse proxy in front (Caddy, Traefik, a load balancer), or mount certificates and add a 443 server to `web/nginx.docker.conf`. If you add a proxy in front, configure nginx's `real_ip` module for it. Otherwise every visitor appears to come from the proxy's IP and they all share one rate limit.
- **Data:** secrets live in the `secrets` volume and logs in the `logs` volume. Redis only holds rate-limit counters and is not persisted.
- **Settings:** any `config.yaml` value can be overridden with an environment variable in `.env` (for example `RATE_LIMIT_ENABLED=false`).
- **Changing the Turnstile site key** requires rebuilding the web image (`docker compose up -d --build web`), because it is baked into the static files.
- **Logs:** in production the backend writes its logs to files in the `logs` volume, not to the console, so `docker compose logs backend` only shows the startup banner. To read them (the volume name starts with the Compose project name, usually the folder name):

  ```bash
  docker run --rm -v anondrop_logs:/logs alpine tail -n 50 /logs/application.log
  ```

- **Network:** the compose file uses the private subnet `172.28.53.0/24`, and the backend trusts only the web container's fixed address `172.28.53.10`. If that subnet clashes with one on your machine, change the subnet, `ipv4_address` and `SERVER_TRUSTED_PROXIES` together. Don't trust the whole subnet: it includes the network gateway, and anyone could then fake their IP and get past the rate limit.
- **Updating:** `git pull && docker compose up -d --build`. Secrets in the volume are kept.

### Manual Deployment

nginx must run on the same machine as the backend, or `server.trusted_proxies` must list the nginx machine's IP. Otherwise all visitors share one rate limit. Put `.env` and `config.yaml` in the service's working directory and set `server.env: production` in `config.yaml`.


```bash
# Build the backend
go build -o anondrop ./cmd/server

# Create systemd service
sudo nano /etc/systemd/system/anondrop.service

[Unit]
Description=AnonDrop Secret Sharing Service
After=network.target

[Service]
Type=simple
User=anondrop
WorkingDirectory=/path/to/anondrop
ExecStart=/path/to/anondrop/executable
Restart=always

[Install]
WantedBy=multi-user.target

# Start service
sudo systemctl enable anondrop
sudo systemctl start anondrop

# Build the frontend
cd web
npm run build

# Copy static files and nginx config
sudo mkdir -p /path/to/anondrop/public
sudo cp -r out/* /path/to/anondrop/public
sudo cp nginx.conf /etc/nginx/conf.d/anondrop.conf

# Check and reload nginx
sudo nginx -t && sudo systemctl reload nginx
```

### Chat connections

Each person in a chat room keeps a WebSocket open, and nginx holds two connections for it (browser and backend). nginx's default `worker_connections 768` therefore runs out at roughly 380 chat users per worker, shared with normal page loads. For more, raise it in `/etc/nginx/nginx.conf` (for example `worker_connections 4096;`) and give the backend a higher open-file limit (`LimitNOFILE=8192` in its systemd unit). Memory is not the limit: a connected chat user costs the backend roughly 10–20 KB.

Chat rooms live only in the backend's memory, so restarting it deletes every room, and the backend can't be scaled to more than one instance.

## Upgrading from an earlier version

This release fixes several bugs and security issues. If you already run AnonDrop:

1. **Deploy the backend and frontend together.** The create request now sends `expiresIn` (for example `"1h"`) instead of an `expiresAt` timestamp, so an old frontend won't work with the new backend.
2. **Delete your old log files.** Earlier versions wrote key material derived from `SERVER_ENCRYPTION_KEY` to `application.log`. The new version no longer does this.
3. **Don't change `SERVER_ENCRYPTION_KEY` straight away.** Stored secrets are encrypted with it and could no longer be read. If you want a new key because of the old logs, change it once the existing secrets have expired. That takes at most 7 days: unopened burn-after-reading secrets are now deleted after 7 days too.
4. **Copy the new `web/nginx.conf`** and run `nginx -t`. The old one sent none of its security headers.
5. **Check your versions:** Go 1.26+ and Node.js 20.9+ to build.
6. **Chat:** copy the new `web/nginx.conf` (or rebuild the `web` image) so `/api/chat/ws` gets the WebSocket upgrade headers. Without them the chat page can't connect.
7. **Custom names:** new secrets need names of 10–32 characters. Secrets that already have shorter names can still be opened. Names are now indexed in `data/secrets/names/`; the server builds that index for existing secrets on first start.

## API Endpoints

The REST API is available at `/api`. Main endpoints:

1. **Create a secret**:

   ```http
   POST /api/secrets
   Content-Type: application/json

   {
     "encryptedContent": {
       "encrypted": "base64_encrypted_data",
       "salt": "base64_salt",
       "iv": "base64_iv"
     },
     "customName": "optionalName10to32chars",
     "expiresIn": "1h",
     "maxViews": 1,
     "captchaToken": "turnstile_token"
   }
   ```

   `expiresIn` is one of `10m`, `30m`, `1h`, `24h`, `7d` (default `10m`). With `"maxViews": 1` the secret is burn-after-reading and `expiresIn` is ignored.

2. **View a secret**:

   ```http
   POST /api/secrets/{id}
   Content-Type: application/json

   {
     "captchaToken": "turnstile_token"
   }
   ```

3. **View a secret by custom name**:

   ```http
   POST /api/secrets/name/{name}
   Content-Type: application/json

   {
     "captchaToken": "turnstile_token"
   }
   ```

## Security Considerations

- All secrets are encrypted using AES-256-GCM
- Client-side encryption with unique salt and IV per secret
- Additional server-side encryption layer (the server won't start without a key)
- Cloudflare Turnstile protection against bots (`security.enable_captcha` turns it off for all endpoints)
- Optional rate limiting with Redis, keyed on the visitor's real IP
- The backend trusts `X-Forwarded-For` only from `server.trusted_proxies`
- Burn-after-reading secrets are returned to exactly one request, even when several arrive at once
- Automatic cleanup of expired secrets (burn-after-reading secrets are removed after 7 days if never opened)
- Custom names are at least 10 characters. Anyone who guesses a name gets the encrypted secret (and, for a burn-after-reading secret, deletes it), so the password is what protects it. Use a strong password, and prefer the link over a name for sensitive secrets.
- Security headers (CSP, HSTS, X-Frame-Options) set by nginx
- CORS protection
- Maximum secret size and request body limits (16 KB) and server timeouts

## License

MIT License
