# Public website behind the edge

The website runs from its own project (`/opt/maintafox-website`, repository maintafox-website-V1). The edge only proxies to it.

1. Start the website first: it creates the `maintafox-web` network.
2. Issue the certificate `maintafox.systems` (names `maintafox.systems`, `www.maintafox.systems`). Once DNS points here, renew through the webroot, without stopping the edge:
   `certbot certonly --cert-name maintafox.systems --webroot -w /opt/maintafox-vendor-console/deploy/certbot-webroot -d maintafox.systems -d www.maintafox.systems --deploy-hook "docker exec maintafox-edge nginx -s reload"`
3. In `.env`, append `:deploy/website/compose.yml` to `COMPOSE_FILE`, then `docker compose up -d edge`.

Keep the `COMPOSE_FILE` entry when moving `.env` to a new release folder. Without it the website goes offline.
To turn it off, remove the entry and run `docker compose up -d edge`.
