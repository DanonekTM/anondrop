# AnonDrop Frontend

The Next.js frontend for AnonDrop: one-time encrypted secrets and temporary end-to-end encrypted group chat.

## Project Setup

1. **Environment Setup**:
   Create a `.env.local` file in the `web` directory:

   ```env
   # API Configuration
   NEXT_PUBLIC_API_URL=http://localhost:8081

   # Cloudflare Turnstile
   NEXT_PUBLIC_TURNSTILE_SITE_KEY=your_turnstile_site_key
   ```

   For production behind nginx, set `NEXT_PUBLIC_API_URL=` (empty) so the browser calls `/api` on the same domain. Both values are baked in at build time, so rebuild after changing them. Requires Node.js 20.9 or later.

   The chat connects its WebSocket to the same `NEXT_PUBLIC_API_URL` (`http` becomes `ws`). In development the page runs on port 3000 and the backend on 8081, so the backend accepts sockets from the origins listed under `cors.allowed_origins` in `config.yaml`. The chat's encryption only works on HTTPS or `localhost`.

2. **Install Dependencies**:
   ```bash
   npm install
   # or
   yarn install
   ```

## Development

Run the development server:

```bash
npm run dev
# or
yarn dev
```

The development server will be available at [http://localhost:3000](http://localhost:3000).

## Production Build

For production deployment (e.g., with nginx):

1. **Build the Application**:

   ```bash
   npm run build
   # or
   yarn build
   ```

2. **Output**:
   The build will create a static export in the `out` directory, which can be served by nginx.

## Nginx Configuration

The application is designed to be served behind nginx:

- `nginx.conf`: manual deployment with TLS; nginx must run on the same machine as the backend.
- `nginx.docker.conf`: used by the Docker image (`Dockerfile`); plain HTTP, proxies to the `backend` container.

Keep the security headers in both files the same, and keep every `add_header` in the `server` block. An `add_header` inside a `location` block makes nginx drop all the server-level headers for that location.

## Project Structure

```
web/
├── src/
│   ├── app/                # Next.js app directory
│   │   ├── layout.tsx      # Root layout
│   │   ├── metadata.ts     # Page titles, descriptions, icons
│   │   ├── page.tsx        # Home page (Create Secret, View Secret, Chat tabs)
│   │   ├── view/           # Secret viewing page
│   │   └── chat/           # Chat room page (room ID in the URL fragment)
│   ├── components/         # React components (ui/ holds the shared primitives)
│   └── lib/                # API client, encryption, chat crypto, socket and storage, with tests
├── public/                 # Static assets and icons
├── nginx.conf              # nginx for manual deployment
└── nginx.docker.conf       # nginx for the Docker image
```

## Features

- Modern, responsive UI
- Client-side encryption
- Cloudflare Turnstile integration
- Custom expiry time selection
- Burn after reading support
- Custom secret names
- Temporary end-to-end encrypted group chat (`/chat/#<room>`), see the main README

## Metadata

Page titles, descriptions, icons and Open Graph data live in `src/app/metadata.ts`. Each route's `layout.tsx` picks the matching export (for example `viewMetadata`, `chatMetadata`). The chat page is marked `noindex`.

## Development Notes

- The application uses the App Router of Next.js 16, exported as static files (`output: "export"`)
- Linting uses the ESLint CLI (`npm run lint`), because Next.js 16 removed `next lint`
- Static export is used for production builds
- All encryption is performed client-side before sending to the API (Web Crypto: PBKDF2, HKDF, AES-GCM, HMAC)
- Tests run with Jest (`npm test`); the chat client is tested against a fake server that speaks the real protocol
- Environment variables prefixed with `NEXT_PUBLIC_` are exposed to the browser

## Learn More

- [Next.js Documentation](https://nextjs.org/docs)
- [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/)
- [Web Crypto API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Crypto_API)
