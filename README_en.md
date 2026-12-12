<div align="right">
  <a href="README.md"><img src="https://raw.githubusercontent.com/lipis/flag-icons/main/flags/4x3/ru.svg" alt="Русский" width="30" style="border-radius: 4px;" /></a>
  <a href="README_en.md"><img src="https://raw.githubusercontent.com/lipis/flag-icons/main/flags/4x3/gb.svg" alt="English" width="30" style="border-radius: 4px;" /></a>
</div>

<div align="center">
  <a href="https://holad-demo.onrender.com/" target="_blank" rel="noopener noreferrer" title="Try Holad Live Demo">
    <img src="client/public/icons/favicon_dark.png" alt="Holad Dark Logo" width="150" height="150" style="border-radius: 30px; margin-right: 15px;">
  </a>
  <a href="https://holad-demo.onrender.com/" target="_blank" rel="noopener noreferrer" title="Try Holad Live Demo">
    <img src="client/public/icons/favicon_light.png" alt="Holad Light Logo" width="150" height="150" style="border-radius: 30px; margin-right: 15px;">
  </a>
  <a href="https://holad-demo.onrender.com/" target="_blank" rel="noopener noreferrer" title="Try Holad Live Demo">
    <img src="client/public/icons/logo_cassette.png" alt="Holad Classic Logo" width="150" height="150" style="border-radius: 30px;">
  </a>
  
  # Holad
  
  **Your Next-Generation Audio Experience.** 
  A modern, highly customizable streaming platform and player. Holad acts as an elegant and lightning-fast client for your Subsonic/Navidrome servers.
  While building this project, I was heavily inspired by **Spotify**, **Feishin**, and **Substreamer**. A massive thank you to their developers for their hard work and ideas!

  <br />

  <a href="https://holad-demo.onrender.com/" target="_blank" rel="noopener noreferrer">
    <img src="https://img.shields.io/badge/Live_Demo-Try_in_Browser-1DB954?style=for-the-badge&logoColor=white" alt="Live Demo" style="border-radius: 8px;" />
  </a>

  <p><i>Click any logo above or the Live Demo button to open an interactive demonstration in your browser without installation.</i></p>

  [![GitHub release (latest by date)](https://img.shields.io/github/v/release/FHRha/Holad)](https://github.com/FHRha/Holad/releases)
  [![License: Non-Commercial](https://img.shields.io/badge/License-Non_Commercial-red.svg)](LICENSE)
  [![VirusTotal Scanned](https://img.shields.io/badge/VirusTotal-Scanned-success?logo=virustotal)](https://github.com/FHRha/Holad/releases)

  <br />
  
  <h3>Download Holad</h3>

  <a href="https://github.com/FHRha/Holad/releases/latest">
    <img src="https://img.shields.io/badge/Windows-Setup_.exe_%2F_.msi-0078D6?style=for-the-badge&logo=windows&logoColor=white" alt="Windows Download" style="border-radius: 8px;" />
  </a>
  <a href="https://github.com/FHRha/Holad/releases/latest">
    <img src="https://img.shields.io/badge/Linux-AppImage_%2F_DEB-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Linux Download" style="border-radius: 8px;" />
  </a>
  <a href="https://github.com/FHRha/Holad/releases/latest">
    <img src="https://img.shields.io/badge/Android-APK-3DDC84?style=for-the-badge&logo=android&logoColor=white" alt="Android Download" style="border-radius: 8px;" />
  </a>
  <a href="https://github.com/FHRha/Holad/releases/latest">
    <img src="https://img.shields.io/badge/Web_Server-Self--Hosted_.tar.gz-339933?style=for-the-badge&logo=node.js&logoColor=white" alt="Web Server Download" style="border-radius: 8px;" />
  </a>
  <a href="docs/docker_en.md">
    <img src="https://img.shields.io/badge/Docker-GHCR-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker Container" style="border-radius: 8px;" />
  </a>

  <br />
  <p><i>* P.S. The codebase and build scripts for Apple devices (macOS and iOS) are fully ready, but since the author is a poor student without any Apple products, there's currently no way to compile and publish them </i></p>
</div>

---

## Features

- **Subsonic / Navidrome Integration**: Holad securely proxies requests to your server, encrypts credentials with AES-256-GCM, and provides instant, seamless playback.
- **Modern UI/UX & Customization**: A visually stunning interface with light/dark themes, intuitive gestures (Drag-and-Drop, Pull-to-Dismiss), and customizable app icons (Classic Cassette, Wave Dark, Wave Light).
- **Custom Playlists & Offline Mode**: Create custom playlists with dynamic 2x2 mosaic covers. Native clients (Desktop & Android) support downloading tracks and albums for full offline playback.
- **Advanced Audio Engine**: Smooth Crossfade track transitions, hardware-accelerated Audio Visualizer, backpressure buffering, volume multiplier, and track exclusions (Ignore-list).
- **HoladConnect**: Real-time synchronization of playback state across all your devices. Start listening on PC and pick up seamlessly on mobile!
- **Social Hub & Jam Sessions**: Listen along with friends in real-time. Join rooms, share tracks, and manage a collaborative playback queue.
- **Local Encrypted SQLite Database**: Automatic synchronization of settings, history, playlists, and exclusions across devices. Credentials and tokens are securely encrypted using AES-256-GCM and stored locally in `holad.sqlite`.
- **Deep OS Integration**: Rich system tray menu (Windows/Linux) with album artwork preview, native Android Media Session support (lock screen and notification shade controls), and taskbar integration.
- **Localization**: Built-in multi-language support (currently **Russian** and **English** are available).
- **Self-Hosted & Demo Mode**: Full control over your data. Deploy easily on your own Linux or Windows server, or run a turnkey public showcase using Managed Demo Mode ([interactive live demo](https://holad-demo.onrender.com/)) with an automated guest lease pool and capacity protection.

## Interface Demo

<img src=".github/assets/Holad-en.gif" alt="Interface Demo" style="border-radius: 12px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); width: 100%;" />

## Quick Start

### Deploying with Docker

Holad provides an official multi-arch Docker image (`ghcr.io/fhrha/holad:latest`) with support for x86_64 and ARM64 (Raspberry Pi), auto-updates via Watchtower, and online database backups.

Detailed configuration guides, environment parameters, and ready-to-use recipes (stacks with Navidrome, Caddy, Nginx):
- <a href="docs/docker_en.md"><img src="https://raw.githubusercontent.com/lipis/flag-icons/main/flags/4x3/gb.svg" alt="English" width="20" style="border-radius: 2px; vertical-align: middle; margin-right: 4px;" /></a> [**Docker Deployment Guide (English)**](docs/docker_en.md)
- <a href="docs/docker.md"><img src="https://raw.githubusercontent.com/lipis/flag-icons/main/flags/4x3/ru.svg" alt="Русский" width="20" style="border-radius: 2px; vertical-align: middle; margin-right: 4px;" /></a> [**Руководство по Docker на русском**](docs/docker.md)

---

### Bare-metal Installation without Docker (Linux)

If you prefer installing directly onto your host OS:

```bash
curl -sSL https://raw.githubusercontent.com/FHRha/Holad/main/install.sh | bash
```

The script interactively prompts for the internal port (default 4000), web base path (`BASE_PATH`, default `/` for root, or any subpath like `/Holad`), and `systemd` service creation.
Parameters can be passed directly on the command line:
```bash
curl -sSL https://raw.githubusercontent.com/FHRha/Holad/main/install.sh | bash -s -- --port 4000 --base-path /Holad
```
*For manual builds, use `build_release.sh` (Linux/macOS) or `build_release.bat` (Windows).*

### Nginx Configuration

All Holad components (interface, login page, Jam sessions, WebSockets, API, and static assets) are strictly encapsulated inside `BASE_PATH`. The server automatically sets `X-Accel-Buffering: no` for audio streams to prevent buffering delays in Nginx.

To ensure reliable WebSocket connections (Holad Connect) and prevent `Invalid Upgrade header` errors, it is recommended to define a dedicated socket location:

#### If Holad runs under a subpath (`BASE_PATH=/Holad`):
```nginx
# Holad audio streaming (unbuffered with concurrent connection limit)
location /Holad/api/stream/ {
    limit_conn stream_conn 4;
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}

# Holad Connect and Jam WebSockets
location /Holad/socket.io/ {
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
    proxy_set_header Upgrade "websocket";
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
}

# Web UI and REST API
location /Holad/ {
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
}

location = /Holad {
    return 301 /Holad/;
}
```

#### If Holad runs at the root of a domain (`BASE_PATH=/`):
```nginx
# Holad audio streaming (unbuffered with concurrent connection limit)
location /api/stream/ {
    limit_conn stream_conn 4;
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}

# Holad Connect and Jam WebSockets
location /socket.io/ {
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
    proxy_set_header Upgrade "websocket";
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
}

# Main Web UI and REST API
location / {
    proxy_pass http://127.0.0.1:4000;
    include snippets/proxy-params.conf;
}
```

> [!TIP]
> **Standard `snippets/proxy-params.conf` (or system `proxy_params`):**
> Ensure the shared snippet contains only standard headers without `Upgrade`/`Connection` to avoid header duplication:
> ```nginx
> proxy_set_header Host $host;
> proxy_set_header X-Real-IP $remote_addr;
> proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
> proxy_set_header X-Forwarded-Proto $scheme;
> proxy_set_header X-Forwarded-Host $host;
> proxy_http_version 1.1;
> ```
>
> **Recommended Nginx security settings:**
> Inside `http { ... }` (`/etc/nginx/nginx.conf`):
> ```nginx
> server_tokens off;
> limit_conn_zone $binary_remote_addr zone=stream_conn:10m;
> ```
> Inside `server { ... }` (for HTTPS):
> ```nginx
> add_header X-Content-Type-Options "nosniff" always;
> add_header X-Frame-Options "SAMEORIGIN" always;
> add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
> # Optional: CSP (test with Content-Security-Policy-Report-Only first to avoid breaking external cover art or WebSockets)
> add_header Content-Security-Policy "default-src 'self'; connect-src 'self' wss: https:; img-src 'self' data: blob: https:; media-src 'self' blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'self';" always;
> ```

After saving the configuration, run `sudo nginx -t && sudo systemctl restart nginx`.

### Login Issues (NAT Loopback)
To protect against SSRF, the Holad server only allows login if the URL you enter in the browser matches the external domain exactly. However, if Holad is installed on your home network, the server's attempt to verify this domain might hang due to your router blocking "u-turn" traffic (lack of Hairpin NAT).
To fix this, tell the server to route its own domain to localhost directly:
```bash
echo "127.0.0.1 YOUR_DOMAIN" | sudo tee -a /etc/hosts
```

## Architecture

- **Frontend**: React 19, Vite, TailwindCSS, Zustand, Framer Motion, Socket.io-client, dnd-kit.
- **Backend**: Node.js, Express, Socket.io (for HoladConnect and Jam sessions), SQLite (better-sqlite3), AES-256-GCM, TypeScript.
- **Desktop**: Tauri v2 (Rust).
- **Mobile**: Capacitor 8 (Android).

## License

This project is licensed under the **GNU Affero General Public License v3.0 (AGPLv3)**. See the [LICENSE](LICENSE) file for details.
